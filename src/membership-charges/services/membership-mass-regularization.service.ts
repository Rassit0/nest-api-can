import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma.service';
import {
  PlayerMembershipStatus,
  TypeMembershipCharge,
} from 'src/generated/prisma/client';
import { DateUtils } from 'src/utils/date.utils';
import { PrismaErrorUtils } from 'src/utils/prisma-error.util';
import { MembershipRepository } from '../repositories/membership.repository';
import {
  MembershipGenerationService,
  PendingMembershipChargePreview,
} from './membership-generation.service';
import { MembershipChargesService } from '../membership-charges.service';
import {
  LateFeePreviewItem,
  MembershipLateFeeService,
} from '../../membership-late-fee/membership-late-fee.service';

export interface SkippedReasonSummary {
  reason: string;
  count: number;
}

export interface MembershipRegularizationSummary {
  evaluatedMemberships: number;
  pendingChargesDetected: number;
  chargesToGenerate: number;
  chargesGenerated: number;
  skippedCount: number;
  skippedReasons: SkippedReasonSummary[];
  totalAmount: number;
  items: PendingMembershipChargePreview[];
}

export interface LateFeeRegularizationSummary {
  evaluatedCharges: number;
  lateFeesDetected: number;
  lateFeesToRegularize: number;
  lateFeesRegularized: number;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  skippedReasons: SkippedReasonSummary[];
  totalAmount: number;
  items: LateFeePreviewItem[];
}

export interface MassRegularizationResult {
  mode: 'PREVIEW' | 'EXECUTION';
  evaluatedAt: string;
  completed: boolean;
  membershipRegularization: MembershipRegularizationSummary;
  lateFeeRegularization: LateFeeRegularizationSummary;
  warnings: string[];
  errors: string[];
}

const MAX_DETAIL_ITEMS = 50;
const LATE_FEE_ELIGIBLE_STATUSES = new Set<PlayerMembershipStatus>([
  PlayerMembershipStatus.ACTIVE,
  PlayerMembershipStatus.PENDING_ACTIVE,
  PlayerMembershipStatus.SUSPENDED,
]);

@Injectable()
export class MembershipMassRegularizationService {
  private readonly logger = new Logger(
    MembershipMassRegularizationService.name,
  );
  private isProcessing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly membershipRepo: MembershipRepository,
    private readonly generationService: MembershipGenerationService,
    private readonly membershipChargesService: MembershipChargesService,
    private readonly lateFeeService: MembershipLateFeeService,
  ) {}

  public isRunning(): boolean {
    return this.isProcessing;
  }

  /**
   * Previsualización integral (solo lectura, CERO escrituras en base de datos):
   * 1. Detecta cargos de membresías exigibles aún no generados.
   * 2. Detecta moras aplicables sobre cargos vencidos existentes y proyecta
   *    las moras que aplicarían a los nuevos cargos vencidos tras generarse.
   */
  async previewMassRegularization(
    evaluationDate: Date = DateUtils.getEndOfLocalDayInUTC(new Date()),
  ): Promise<MassRegularizationResult> {
    const warnings: string[] = [];
    const errors: string[] = [];

    if (
      this.isProcessing ||
      this.membershipChargesService.isDailyProcessing() ||
      this.lateFeeService.isDailyProcessing()
    ) {
      warnings.push(
        'Hay un proceso de generación o regularización en ejecución; los datos previsualizados pueden variar al finalizar.',
      );
    }

    // Fase A: Previsualizar cargos de membresía pendientes
    const memberships =
      await this.membershipRepo.getMembershipsForMassRegularization();

    const membershipSkipMap = new Map<string, number>();
    const addMembershipSkip = (reason: string) =>
      membershipSkipMap.set(reason, (membershipSkipMap.get(reason) || 0) + 1);

    const allPendingCharges: PendingMembershipChargePreview[] = [];
    const projectedOverdueLateFees: LateFeePreviewItem[] = [];
    let membershipSkippedCount = 0;
    let membershipTotalAmount = 0;
    let projectedEvaluatedCharges = 0;
    let projectedLateFeeSkippedCount = 0;
    const projectedLateFeeSkipMap = new Map<string, number>();
    const addProjectedLateFeeSkip = (reason: string) =>
      projectedLateFeeSkipMap.set(
        reason,
        (projectedLateFeeSkipMap.get(reason) || 0) + 1,
      );

    for (const membership of memberships) {
      const preview = await this.generationService.previewPendingCharges(
        this.prisma,
        membership,
        evaluationDate,
      );

      if (preview.pendingCharges.length === 0) {
        membershipSkippedCount++;
        addMembershipSkip(
          preview.skipReason || 'Sin ciclos pendientes de generación',
        );
        continue;
      }

      for (const pendingCharge of preview.pendingCharges) {
        allPendingCharges.push(pendingCharge);
        membershipTotalAmount += pendingCharge.amount;

        // Proyectar mora si el nuevo cargo recurrente/temporada nacerá vencido y elegible
        const isLateFeeType =
          pendingCharge.type === TypeMembershipCharge.RECURRING_FEE ||
          pendingCharge.type === TypeMembershipCharge.SEASON_FEE;

        if (
          isLateFeeType &&
          LATE_FEE_ELIGIBLE_STATUSES.has(membership.status) &&
          pendingCharge.dueDate < evaluationDate
        ) {
          projectedEvaluatedCharges++;
          if (!membership.teamSeason.billingConfig?.lateFeeEnabled) {
            projectedLateFeeSkippedCount++;
            addProjectedLateFeeSkip(
              'Mora deshabilitada en la configuración de temporada',
            );
          } else {
            const projectedLateFee = this.lateFeeService.calculateLateFeePure(
              `pending-${membership.id}-${pendingCharge.billingYear ?? '0'}-${pendingCharge.billingMonth ?? '0'}-${pendingCharge.billingCycle ?? '0'}`,
              pendingCharge.dueDate,
              membership.teamSeason as any,
              membership as any,
              evaluationDate,
            );

            if (projectedLateFee.totalLateFeeAmount > 0) {
              projectedOverdueLateFees.push({
                baseChargeId: projectedLateFee.baseChargeId,
                membershipId: membership.id,
                description: pendingCharge.description,
                dueDate: pendingCharge.dueDate,
                action: 'CREATE',
                amount: projectedLateFee.totalLateFeeAmount,
                deltaAmount: projectedLateFee.totalLateFeeAmount,
                penaltyDays: projectedLateFee.penaltyDays,
                source: 'PENDING_MEMBERSHIP_CHARGE',
              });
            } else {
              projectedLateFeeSkippedCount++;
              addProjectedLateFeeSkip(
                'Dentro del período de gracia o sin días penalizables',
              );
            }
          }
        }
      }
    }

    // Fase B: Previsualizar moras sobre cargos ya existentes en BD
    const existingLateFeePreview =
      await this.lateFeeService.previewDailyLateFees(evaluationDate);

    // Combinar razones de omisión de mora (existentes + proyectadas)
    const combinedLateFeeSkipMap = new Map<string, number>();
    for (const entry of existingLateFeePreview.skippedReasons) {
      combinedLateFeeSkipMap.set(
        entry.reason,
        (combinedLateFeeSkipMap.get(entry.reason) || 0) + entry.count,
      );
    }
    for (const [reason, count] of projectedLateFeeSkipMap.entries()) {
      combinedLateFeeSkipMap.set(
        reason,
        (combinedLateFeeSkipMap.get(reason) || 0) + count,
      );
    }

    const combinedLateFeeItems = [
      ...existingLateFeePreview.items,
      ...projectedOverdueLateFees,
    ];
    const projectedLateFeeAmount = projectedOverdueLateFees.reduce(
      (acc, item) => acc + item.deltaAmount,
      0,
    );

    return {
      mode: 'PREVIEW',
      evaluatedAt: evaluationDate.toISOString(),
      completed: true,
      membershipRegularization: {
        evaluatedMemberships: memberships.length,
        pendingChargesDetected: allPendingCharges.length,
        chargesToGenerate: allPendingCharges.length,
        chargesGenerated: 0,
        skippedCount: membershipSkippedCount,
        skippedReasons: Array.from(membershipSkipMap.entries()).map(
          ([reason, count]) => ({ reason, count }),
        ),
        totalAmount: Number(membershipTotalAmount.toFixed(2)),
        items: allPendingCharges.slice(0, MAX_DETAIL_ITEMS),
      },
      lateFeeRegularization: {
        evaluatedCharges:
          existingLateFeePreview.evaluatedCharges + projectedEvaluatedCharges,
        lateFeesDetected: combinedLateFeeItems.length,
        lateFeesToRegularize: combinedLateFeeItems.length,
        lateFeesRegularized: 0,
        createdCount: 0,
        updatedCount: 0,
        skippedCount:
          existingLateFeePreview.skippedCount + projectedLateFeeSkippedCount,
        skippedReasons: Array.from(combinedLateFeeSkipMap.entries()).map(
          ([reason, count]) => ({ reason, count }),
        ),
        totalAmount: Number(
          (existingLateFeePreview.totalAmount + projectedLateFeeAmount).toFixed(
            2,
          ),
        ),
        items: combinedLateFeeItems.slice(0, MAX_DETAIL_ITEMS),
      },
      warnings,
      errors,
    };
  }

  /**
   * Ejecución integral de regularización (transaccional, idempotente y segura ante Cron):
   * Paso 1: Genera los cargos de membresías pendientes exigibles.
   * Paso 2: Evalúa y regulariza las moras aplicables (incluyendo los nuevos cargos vencidos).
   */
  async executeMassRegularization(
    evaluationDate: Date = DateUtils.getEndOfLocalDayInUTC(new Date()),
  ): Promise<MassRegularizationResult> {
    if (
      this.isProcessing ||
      this.membershipChargesService.isDailyProcessing() ||
      this.lateFeeService.isDailyProcessing()
    ) {
      const warning =
        'Ya existe un proceso de regularización o tarea programada (Cron Job) en ejecución. Intente nuevamente en unos instantes.';
      this.logger.warn(warning);
      return {
        mode: 'EXECUTION',
        evaluatedAt: evaluationDate.toISOString(),
        completed: false,
        membershipRegularization: {
          evaluatedMemberships: 0,
          pendingChargesDetected: 0,
          chargesToGenerate: 0,
          chargesGenerated: 0,
          skippedCount: 0,
          skippedReasons: [],
          totalAmount: 0,
          items: [],
        },
        lateFeeRegularization: {
          evaluatedCharges: 0,
          lateFeesDetected: 0,
          lateFeesToRegularize: 0,
          lateFeesRegularized: 0,
          createdCount: 0,
          updatedCount: 0,
          skippedCount: 0,
          skippedReasons: [],
          totalAmount: 0,
          items: [],
        },
        warnings: [warning],
        errors: [],
      };
    }

    if (!this.membershipChargesService.tryAcquireDailyLock()) {
      const warning =
        'El proceso diario de generación de cargos acaba de iniciar (Cron Job). Intente nuevamente en unos instantes.';
      this.logger.warn(warning);
      return {
        mode: 'EXECUTION',
        evaluatedAt: evaluationDate.toISOString(),
        completed: false,
        membershipRegularization: {
          evaluatedMemberships: 0,
          pendingChargesDetected: 0,
          chargesToGenerate: 0,
          chargesGenerated: 0,
          skippedCount: 0,
          skippedReasons: [],
          totalAmount: 0,
          items: [],
        },
        lateFeeRegularization: {
          evaluatedCharges: 0,
          lateFeesDetected: 0,
          lateFeesToRegularize: 0,
          lateFeesRegularized: 0,
          createdCount: 0,
          updatedCount: 0,
          skippedCount: 0,
          skippedReasons: [],
          totalAmount: 0,
          items: [],
        },
        warnings: [warning],
        errors: [],
      };
    }

    if (!this.lateFeeService.tryAcquireDailyLock()) {
      this.membershipChargesService.releaseDailyLock();
      const warning =
        'El proceso diario de cálculo de moras acaba de iniciar (Cron Job). Intente nuevamente en unos instantes.';
      this.logger.warn(warning);
      return {
        mode: 'EXECUTION',
        evaluatedAt: evaluationDate.toISOString(),
        completed: false,
        membershipRegularization: {
          evaluatedMemberships: 0,
          pendingChargesDetected: 0,
          chargesToGenerate: 0,
          chargesGenerated: 0,
          skippedCount: 0,
          skippedReasons: [],
          totalAmount: 0,
          items: [],
        },
        lateFeeRegularization: {
          evaluatedCharges: 0,
          lateFeesDetected: 0,
          lateFeesToRegularize: 0,
          lateFeesRegularized: 0,
          createdCount: 0,
          updatedCount: 0,
          skippedCount: 0,
          skippedReasons: [],
          totalAmount: 0,
          items: [],
        },
        warnings: [warning],
        errors: [],
      };
    }

    this.isProcessing = true;
    const warnings: string[] = [];
    const errors: string[] = [];

    const membershipSkipMap = new Map<string, number>();
    const addMembershipSkip = (reason: string) =>
      membershipSkipMap.set(reason, (membershipSkipMap.get(reason) || 0) + 1);

    let evaluatedMemberships = 0;
    let pendingChargesDetected = 0;
    let chargesGenerated = 0;
    let membershipSkippedCount = 0;
    let membershipTotalAmount = 0;
    const generatedItems: PendingMembershipChargePreview[] = [];

    let lateFeeSummary: LateFeeRegularizationSummary = {
      evaluatedCharges: 0,
      lateFeesDetected: 0,
      lateFeesToRegularize: 0,
      lateFeesRegularized: 0,
      createdCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      skippedReasons: [],
      totalAmount: 0,
      items: [],
    };
    let lateFeeCompleted = true;

    try {
      this.logger.log(
        'Iniciando regularización integral masiva de membresías y mora...',
      );

      // PASO 1: Generación de cargos de membresías pendientes (ANTES de evaluar mora)
      const memberships =
        await this.membershipRepo.getMembershipsForMassRegularization();
      evaluatedMemberships = memberships.length;

      const chunkSize = 50;
      for (let i = 0; i < memberships.length; i += chunkSize) {
        const chunk = memberships.slice(i, i + chunkSize);

        for (const membership of chunk) {
          try {
            const preview = await this.generationService.previewPendingCharges(
              this.prisma,
              membership,
              evaluationDate,
            );

            if (preview.pendingCharges.length === 0) {
              membershipSkippedCount++;
              addMembershipSkip(
                preview.skipReason || 'Sin ciclos pendientes de generación',
              );
              continue;
            }

            pendingChargesDetected += preview.pendingCharges.length;

            const createdChargeIds = await this.prisma.$transaction(
              async (tx) => {
                return await this.generationService.ensureMembershipCharges(
                  tx,
                  membership,
                  evaluationDate,
                  { skipInlineLateFee: true },
                );
              },
              {
                maxWait: 5000,
                timeout: 15000,
              },
            );

            chargesGenerated += createdChargeIds.length;

            if (createdChargeIds.length === 0) {
              membershipSkippedCount++;
              addMembershipSkip(
                'Cargos del período ya generados (verificado en transacción)',
              );
            } else {
              const itemsToRecord = preview.pendingCharges.slice(
                0,
                createdChargeIds.length,
              );
              for (const item of itemsToRecord) {
                membershipTotalAmount += item.amount;
                if (generatedItems.length < MAX_DETAIL_ITEMS) {
                  generatedItems.push(item);
                }
              }

              if (createdChargeIds.length < preview.pendingCharges.length) {
                warnings.push(
                  `Membresía ${membership.id}: se detectaron ${preview.pendingCharges.length} cargos pendientes y se generaron ${createdChargeIds.length} (el resto ya existía).`,
                );
              }
            }
          } catch (error: unknown) {
            const errorMessage =
              error instanceof Error ? error.message : 'Error inesperado';
            if (
              PrismaErrorUtils.isUniqueConstraintViolation(error) ||
              errorMessage.includes('OCC_POINTER_CHANGED')
            ) {
              const reason =
                'Omitido por ejecución concurrente (otro proceso ya generó el cargo)';
              membershipSkippedCount++;
              addMembershipSkip(reason);
              warnings.push(`Membresía ${membership.id}: ${reason}`);
              this.logger.warn(
                `Colisión concurrente prevenida para membresía ${membership.id}: ${errorMessage}`,
              );
            } else {
              this.logger.error(
                `Error generando cargos para la membresía ${membership.id} (rollback aplicado):`,
                error,
              );
              errors.push(
                `Error en membresía ${membership.id} (transacción revertida): ${errorMessage}`,
              );
            }
          }
        }
      }

      // PASO 2: Regularización de mora (evalúa cargos existentes y los recién creados en Paso 1)
      try {
        const lateFeeReport =
          await this.lateFeeService.applyDailyLateFeesWithReport(
            evaluationDate,
            { lockAlreadyAcquired: true },
          );

        if (lateFeeReport.concurrentSkip) {
          lateFeeCompleted = false;
        }

        lateFeeSummary = {
          evaluatedCharges: lateFeeReport.evaluatedCharges,
          lateFeesDetected: lateFeeReport.lateFeesDetected,
          lateFeesToRegularize: lateFeeReport.lateFeesToRegularize,
          lateFeesRegularized: lateFeeReport.lateFeesRegularized,
          createdCount: lateFeeReport.createdCount,
          updatedCount: lateFeeReport.updatedCount,
          skippedCount: lateFeeReport.skippedCount,
          skippedReasons: lateFeeReport.skippedReasons,
          totalAmount: lateFeeReport.totalAmount,
          items: lateFeeReport.items.slice(0, MAX_DETAIL_ITEMS),
        };

        warnings.push(...lateFeeReport.warnings);
        errors.push(...lateFeeReport.errors);

        this.logger.log(
          `Regularización integral finalizada: ${chargesGenerated} cargos generados, ${lateFeeReport.lateFeesRegularized} moras regularizadas.`,
        );
      } catch (lateFeeError: unknown) {
        lateFeeCompleted = false;
        const message =
          lateFeeError instanceof Error
            ? lateFeeError.message
            : 'Error inesperado al regularizar moras';
        this.logger.error(
          'Error crítico en Paso 2 (regularización de mora). Los cargos generados en Paso 1 se conservan íntegros:',
          lateFeeError,
        );
        errors.push(
          `Error en regularización de mora (Paso 2): ${message}. Los cargos de membresía ya generados se conservaron; puede volver a ejecutar la regularización para completar las moras pendientes sin duplicados.`,
        );
      }
    } finally {
      this.lateFeeService.releaseDailyLock();
      this.membershipChargesService.releaseDailyLock();
      this.isProcessing = false;
    }

    return {
      mode: 'EXECUTION',
      evaluatedAt: evaluationDate.toISOString(),
      completed: lateFeeCompleted && errors.length === 0,
      membershipRegularization: {
        evaluatedMemberships,
        pendingChargesDetected,
        chargesToGenerate: pendingChargesDetected,
        chargesGenerated,
        skippedCount: membershipSkippedCount,
        skippedReasons: Array.from(membershipSkipMap.entries()).map(
          ([reason, count]) => ({ reason, count }),
        ),
        totalAmount: Number(membershipTotalAmount.toFixed(2)),
        items: generatedItems,
      },
      lateFeeRegularization: lateFeeSummary,
      warnings,
      errors,
    };
  }
}
