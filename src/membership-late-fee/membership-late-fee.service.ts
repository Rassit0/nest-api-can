import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma.service';
import {
  Prisma,
  StatusCharge,
  TypeMembershipCharge,
} from 'src/generated/prisma/client';
import { DateUtils } from 'src/utils/date.utils';
import {
  LateFeeRepository,
  ChargeWithLateFeeRelations,
} from './repositories/late-fee.repository';

export interface LateFeeSkippedReason {
  reason: string;
  count: number;
}

export interface LateFeePreviewItem {
  baseChargeId: string;
  membershipId: string | null;
  description: string;
  dueDate: Date;
  action: 'CREATE' | 'UPDATE';
  amount: number;
  deltaAmount: number;
  penaltyDays: number;
  source: 'EXISTING_CHARGE' | 'PENDING_MEMBERSHIP_CHARGE';
}

export interface LateFeeRegularizationReport {
  concurrentSkip: boolean;
  evaluatedCharges: number;
  lateFeesDetected: number;
  lateFeesToRegularize: number;
  lateFeesRegularized: number;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  skippedReasons: LateFeeSkippedReason[];
  totalAmount: number;
  items: LateFeePreviewItem[];
  warnings: string[];
  errors: string[];
}

type LateFeeProcessOutcome =
  | { status: 'CREATED'; amount: number; deltaAmount: number; penaltyDays: number }
  | { status: 'UPDATED'; amount: number; deltaAmount: number; penaltyDays: number }
  | { status: 'SKIPPED'; reason: string };

@Injectable()
export class MembershipLateFeeService {
  private readonly logger = new Logger(MembershipLateFeeService.name);
  private isProcessing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly lateFeeRepo: LateFeeRepository,
  ) {}

  public isDailyProcessing(): boolean {
    return this.isProcessing;
  }

  public tryAcquireDailyLock(): boolean {
    if (this.isProcessing) return false;
    this.isProcessing = true;
    return true;
  }

  public releaseDailyLock(): void {
    this.isProcessing = false;
  }

  /**
   * Proceso principal para aplicar recargos a todos los cargos vencidos en el sistema.
   * Este método puede ser llamado por un Cron Job todas las noches.
   */
  async applyDailyLateFees() {
    await this.applyDailyLateFeesWithReport();
  }

  /**
   * Previsualización de solo lectura (sin escrituras en base de datos) de las moras
   * aplicables sobre los cargos vencidos ya existentes en el sistema.
   */
  async previewDailyLateFees(
    evaluationDate: Date = DateUtils.getEndOfLocalDayInUTC(new Date()),
  ): Promise<LateFeeRegularizationReport> {
    const overdueCharges =
      await this.lateFeeRepo.findOverdueCharges(evaluationDate);

    const skippedMap = new Map<string, number>();
    const addSkip = (reason: string) =>
      skippedMap.set(reason, (skippedMap.get(reason) || 0) + 1);

    const items: LateFeePreviewItem[] = [];
    let skippedCount = 0;
    let totalAmount = 0;

    for (const baseCharge of overdueCharges) {
      const billingConfig =
        baseCharge.membershipCharges?.[0]?.playerMembership?.teamSeason
          ?.billingConfig;
      const membershipId =
        baseCharge.membershipCharges?.[0]?.playerMembershipId || null;

      if (!billingConfig?.lateFeeEnabled) {
        skippedCount++;
        addSkip('Mora deshabilitada en la configuración de temporada');
        continue;
      }

      const preview = this.calculateLateFee(baseCharge, evaluationDate);
      if (preview.totalLateFeeAmount <= 0) {
        skippedCount++;
        addSkip('Dentro del período de gracia o sin días penalizables');
        continue;
      }

      const existingLateFee =
        await this.lateFeeRepo.findExistingLateFeeChargeReadOnly(baseCharge.id);

      if (existingLateFee) {
        const previousAmount = Number(existingLateFee.amount);
        const pendingAmount = Number(existingLateFee.pendingAmount);

        const isCompletelyUnpaid =
          existingLateFee.status === StatusCharge.PENDING &&
          previousAmount === pendingAmount;

        if (isCompletelyUnpaid) {
          if (preview.totalLateFeeAmount !== previousAmount) {
            const delta = Number(
              (preview.totalLateFeeAmount - previousAmount).toFixed(2),
            );
            items.push({
              baseChargeId: baseCharge.id,
              membershipId,
              description: baseCharge.description?.trim() || 'Cargo original',
              dueDate: baseCharge.dueDate,
              action: 'UPDATE',
              amount: preview.totalLateFeeAmount,
              deltaAmount: delta,
              penaltyDays: preview.penaltyDays,
              source: 'EXISTING_CHARGE',
            });
            totalAmount += Math.max(0, delta);
          } else {
            skippedCount++;
            addSkip('Mora ya generada y actualizada');
          }
        } else if (
          existingLateFee.status === StatusCharge.PENDING ||
          existingLateFee.status === StatusCharge.PARTIAL ||
          existingLateFee.status === StatusCharge.PAID
        ) {
          const difference = Number(
            (preview.totalLateFeeAmount - previousAmount).toFixed(2),
          );
          if (difference > 0) {
            items.push({
              baseChargeId: baseCharge.id,
              membershipId,
              description: baseCharge.description?.trim() || 'Cargo original',
              dueDate: baseCharge.dueDate,
              action: 'UPDATE',
              amount: preview.totalLateFeeAmount,
              deltaAmount: difference,
              penaltyDays: preview.penaltyDays,
              source: 'EXISTING_CHARGE',
            });
            totalAmount += difference;
          } else {
            skippedCount++;
            addSkip('Mora ya generada y actualizada');
          }
        } else {
          skippedCount++;
          addSkip('Cargo de mora en estado no regularizable');
        }
      } else {
        items.push({
          baseChargeId: baseCharge.id,
          membershipId,
          description: baseCharge.description?.trim() || 'Cargo original',
          dueDate: baseCharge.dueDate,
          action: 'CREATE',
          amount: preview.totalLateFeeAmount,
          deltaAmount: preview.totalLateFeeAmount,
          penaltyDays: preview.penaltyDays,
          source: 'EXISTING_CHARGE',
        });
        totalAmount += preview.totalLateFeeAmount;
      }
    }

    return {
      concurrentSkip: false,
      evaluatedCharges: overdueCharges.length,
      lateFeesDetected: items.length,
      lateFeesToRegularize: items.length,
      lateFeesRegularized: 0,
      createdCount: 0,
      updatedCount: 0,
      skippedCount,
      skippedReasons: Array.from(skippedMap.entries()).map(([reason, count]) => ({
        reason,
        count,
      })),
      totalAmount: Number(totalAmount.toFixed(2)),
      items,
      warnings: [],
      errors: [],
    };
  }

  /**
   * Ejecuta la regularización de moras sobre todos los cargos vencidos y devuelve
   * métricas detalladas y verificables de la operación.
   */
  async applyDailyLateFeesWithReport(
    evaluationDate: Date = DateUtils.getEndOfLocalDayInUTC(new Date()),
    options?: { lockAlreadyAcquired?: boolean },
  ): Promise<LateFeeRegularizationReport> {
    const manageLock = !options?.lockAlreadyAcquired;
    if (manageLock && this.isProcessing) {
      const warning =
        'El proceso diario de cálculo de recargos ya se encuentra en ejecución. Omitiendo llamada concurrente.';
      this.logger.warn(warning);
      return {
        concurrentSkip: true,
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
        warnings: [warning],
        errors: [],
      };
    }

    if (manageLock) {
      this.isProcessing = true;
    }
    const skippedMap = new Map<string, number>();
    const addSkip = (reason: string) =>
      skippedMap.set(reason, (skippedMap.get(reason) || 0) + 1);

    let evaluatedCharges = 0;
    let lateFeesDetected = 0;
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let totalAmount = 0;
    const items: LateFeePreviewItem[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];

    try {
      this.logger.log('Iniciando proceso diario de cálculo de recargos...');

      const overdueCharges =
        await this.lateFeeRepo.findOverdueCharges(evaluationDate);
      evaluatedCharges = overdueCharges.length;

      this.logger.log(
        `Se encontraron ${overdueCharges.length} cargos vencidos base.`,
      );

      const chunkSize = 50;
      for (let i = 0; i < overdueCharges.length; i += chunkSize) {
        const chunk = overdueCharges.slice(i, i + chunkSize);

        for (const baseCharge of chunk) {
          try {
            const outcome = await this.prisma.$transaction(
              async (tx) => {
                return await this.processChargeLateFee(
                  tx,
                  baseCharge,
                  evaluationDate,
                );
              },
              {
                maxWait: 5000,
                timeout: 15000,
              },
            );

            const membershipId =
              baseCharge.membershipCharges?.[0]?.playerMembershipId || null;

            if (outcome.status === 'CREATED') {
              lateFeesDetected++;
              createdCount++;
              totalAmount += outcome.deltaAmount;
              items.push({
                baseChargeId: baseCharge.id,
                membershipId,
                description: baseCharge.description?.trim() || 'Cargo original',
                dueDate: baseCharge.dueDate,
                action: 'CREATE',
                amount: outcome.amount,
                deltaAmount: outcome.deltaAmount,
                penaltyDays: outcome.penaltyDays,
                source: 'EXISTING_CHARGE',
              });
            } else if (outcome.status === 'UPDATED') {
              lateFeesDetected++;
              updatedCount++;
              totalAmount += Math.max(0, outcome.deltaAmount);
              items.push({
                baseChargeId: baseCharge.id,
                membershipId,
                description: baseCharge.description?.trim() || 'Cargo original',
                dueDate: baseCharge.dueDate,
                action: 'UPDATE',
                amount: outcome.amount,
                deltaAmount: outcome.deltaAmount,
                penaltyDays: outcome.penaltyDays,
                source: 'EXISTING_CHARGE',
              });
            } else {
              skippedCount++;
              addSkip(outcome.reason);
              if (outcome.reason.includes('concurrente')) {
                warnings.push(
                  `Cargo ${baseCharge.id}: ${outcome.reason}`,
                );
              }
            }
          } catch (error: unknown) {
            const errorMessage =
              error instanceof Error ? error.message : 'Error inesperado';
            this.logger.error(
              `Error procesando recargos para el cargo ID ${baseCharge.id}:`,
              error,
            );
            errors.push(
              `Error al regularizar mora del cargo ${baseCharge.id}: ${errorMessage}`,
            );
          }
        }
      }

      this.logger.log('Proceso de recargos finalizado.');
    } finally {
      if (manageLock) {
        this.isProcessing = false;
      }
    }

    const lateFeesRegularized = createdCount + updatedCount;
    return {
      concurrentSkip: false,
      evaluatedCharges,
      lateFeesDetected,
      lateFeesToRegularize: lateFeesDetected,
      lateFeesRegularized,
      createdCount,
      updatedCount,
      skippedCount,
      skippedReasons: Array.from(skippedMap.entries()).map(([reason, count]) => ({
        reason,
        count,
      })),
      totalAmount: Number(totalAmount.toFixed(2)),
      items,
      warnings,
      errors,
    };
  }

  /**
   * Lógica interna para evaluar y aplicar la mora a un cargo individual (CRON / Regularización)
   */
  private async processChargeLateFee(
    tx: Prisma.TransactionClient,
    baseCharge: ChargeWithLateFeeRelations,
    evaluationDate: Date,
  ): Promise<LateFeeProcessOutcome> {
    const billingConfig =
      baseCharge.membershipCharges?.[0]?.playerMembership?.teamSeason
        ?.billingConfig;
    if (!billingConfig?.lateFeeEnabled) {
      return {
        status: 'SKIPPED',
        reason: 'Mora deshabilitada en la configuración de temporada',
      };
    }

    const preview = this.calculateLateFee(baseCharge, evaluationDate);
    if (preview.totalLateFeeAmount <= 0) {
      return {
        status: 'SKIPPED',
        reason: 'Dentro del período de gracia o sin días penalizables',
      };
    }

    const existingLateFeeCharge =
      await this.lateFeeRepo.findExistingLateFeeCharge(tx, baseCharge.id);

    if (existingLateFeeCharge) {
      const previousAmount = Number(existingLateFeeCharge.amount);
      const pendingAmount = Number(existingLateFeeCharge.pendingAmount);

      const isCompletelyUnpaid =
        existingLateFeeCharge.status === StatusCharge.PENDING &&
        previousAmount === pendingAmount;

      if (isCompletelyUnpaid) {
        if (preview.totalLateFeeAmount !== previousAmount) {
          await this.lateFeeRepo.updateLateFeeCharge(
            tx,
            existingLateFeeCharge.id,
            {
              amount: preview.totalLateFeeAmount,
              pendingAmount: preview.totalLateFeeAmount,
              status: StatusCharge.PENDING,
              description: `Mora sobre: ${baseCharge.description?.trim() || 'Cargo original'} (${preview.penaltyDays} x ${preview.lateFeePerDay}/día)`,
            },
          );
          return {
            status: 'UPDATED',
            amount: preview.totalLateFeeAmount,
            deltaAmount: Number((preview.totalLateFeeAmount - previousAmount).toFixed(2)),
            penaltyDays: preview.penaltyDays,
          };
        }
        return {
          status: 'SKIPPED',
          reason: 'Mora ya generada y actualizada',
        };
      } else if (
        existingLateFeeCharge.status === StatusCharge.PENDING ||
        existingLateFeeCharge.status === StatusCharge.PARTIAL ||
        existingLateFeeCharge.status === StatusCharge.PAID
      ) {
        // `difference` representa únicamente la mora aún no materializada.
        const difference = preview.totalLateFeeAmount - previousAmount;

        if (difference > 0) {
          await this.lateFeeRepo.updateLateFeeCharge(
            tx,
            existingLateFeeCharge.id,
            {
              amount: preview.totalLateFeeAmount,
              pendingAmount: pendingAmount + difference,
              status:
                existingLateFeeCharge.status === StatusCharge.PAID
                  ? StatusCharge.PARTIAL
                  : existingLateFeeCharge.status,
              description: `Mora sobre: ${baseCharge.description?.trim() || 'Cargo original'} (${preview.penaltyDays} x ${preview.lateFeePerDay}/día)`,
            },
          );
          return {
            status: 'UPDATED',
            amount: preview.totalLateFeeAmount,
            deltaAmount: Number(difference.toFixed(2)),
            penaltyDays: preview.penaltyDays,
          };
        }
        return {
          status: 'SKIPPED',
          reason: 'Mora ya generada y actualizada',
        };
      }

      return {
        status: 'SKIPPED',
        reason: 'Cargo de mora en estado no regularizable',
      };
    } else {
      const membershipChargeRelation = baseCharge.membershipCharges[0];
      const created = await this.lateFeeRepo.createLateFeeCharge(tx, {
        parentChargeId: baseCharge.id,
        chargeCategory: 'LATE_FEE',
        description: `Mora sobre: ${baseCharge.description?.trim() || 'Cargo original'} (${preview.penaltyDays} días de retraso)`,
        amount: preview.totalLateFeeAmount,
        pendingAmount: preview.totalLateFeeAmount,
        dueDate: evaluationDate,
        status: StatusCharge.PENDING,
        membershipCharges: {
          create: {
            type: TypeMembershipCharge.LATE_FEE,
            playerMembershipId: membershipChargeRelation.playerMembershipId,
            createdByCron: true,
          },
        },
      });
      if (created === null) {
        return {
          status: 'SKIPPED',
          reason: 'Omitido por ejecución concurrente (mora creada por otro proceso)',
        };
      }
      return {
        status: 'CREATED',
        amount: preview.totalLateFeeAmount,
        deltaAmount: preview.totalLateFeeAmount,
        penaltyDays: preview.penaltyDays,
      };
    }
  }

  /**
   * Genera una previsualización matemática de la mora actual sin persistirla.
   */
  async previewLateFee(chargeId: string) {
    const baseCharge = await this.lateFeeRepo.findChargeForLateFee(chargeId);
    if (!baseCharge) {
      throw new NotFoundException(
        'Cargo no encontrado o no pertenece a un CourseSeason.',
      );
    }

    if (baseCharge.status === StatusCharge.CANCELLED) {
      throw new BadRequestException(
        'No se puede generar mora sobre un cargo anulado.',
      );
    }

    // Validar que el cargo base no sea ya una mora
    if (
      baseCharge.membershipCharges?.[0]?.type === TypeMembershipCharge.LATE_FEE
    ) {
      throw new BadRequestException(
        'El cargo seleccionado ya es un recargo por mora.',
      );
    }

    const evaluationDate = DateUtils.getEndOfLocalDayInUTC(new Date());
    const preview = this.calculateLateFee(baseCharge, evaluationDate);

    if (preview.totalLateFeeAmount <= 0) {
      throw new BadRequestException(
        'No hay recargo aplicable en este momento (periodo de gracia activo o cargo no vencido).',
      );
    }

    const existingLateFee = await this.lateFeeRepo.findPendingLateFeeCharge(
      this.prisma,
      chargeId,
    );

    return {
      chargeId: baseCharge.id,
      dueDate: baseCharge.dueDate,
      daysPassed: preview.elapsedDays,
      graceDays: Number(
        baseCharge.membershipCharges[0]?.playerMembership?.teamSeason
          ?.billingConfig?.graceDays || 0,
      ),
      punishableDays: preview.penaltyDays,
      lateFeePerDay: preview.lateFeePerDay,
      totalLateFeeAmount: preview.totalLateFeeAmount,
      originalAmount: Number(baseCharge.amount),
      alreadyHasLateFee: !!existingLateFee,
    };
  }

  /**
   * Aplica un recargo por mora de forma manual (On Demand).
   */
  async applyLateFee(chargeId: string, customAmount?: number) {
    return await this.prisma.$transaction(async (tx) => {
      const baseCharge = await this.lateFeeRepo.findChargeForLateFee(
        chargeId,
        tx,
      );
      if (!baseCharge) {
        throw new NotFoundException(
          'Cargo no encontrado o no pertenece a un CourseSeason.',
        );
      }

      if (baseCharge.status === StatusCharge.CANCELLED) {
        throw new BadRequestException(
          'No se puede generar mora sobre un cargo anulado.',
        );
      }

      if (
        baseCharge.membershipCharges?.[0]?.type ===
        TypeMembershipCharge.LATE_FEE
      ) {
        throw new BadRequestException(
          'El cargo seleccionado ya es un recargo por mora.',
        );
      }

      const evaluationDate = DateUtils.getEndOfLocalDayInUTC(new Date());
      const preview = this.calculateLateFee(baseCharge, evaluationDate);

      const finalAmount =
        customAmount !== undefined ? customAmount : preview.totalLateFeeAmount;

      if (finalAmount <= 0) {
        throw new BadRequestException('El monto de mora es 0 o menor.');
      }

      const existingLateFee = await this.lateFeeRepo.findPendingLateFeeCharge(
        tx,
        chargeId,
      );
      if (existingLateFee) {
        throw new BadRequestException(
          'Ya existe un recargo por mora pendiente de pago para este cargo. Cancele o pague el recargo actual antes de generar uno nuevo.',
        );
      }

      const membershipChargeRelation = baseCharge.membershipCharges[0];

      const baseDesc = baseCharge.description?.trim() || 'Cargo original';

      const description =
        customAmount !== undefined
          ? `Mora sobre: ${baseDesc} (Monto personalizado)`
          : `Mora sobre: ${baseDesc}`;

      const newCharge = await this.lateFeeRepo.createLateFeeCharge(tx, {
        parentChargeId: baseCharge.id,
        chargeCategory: 'LATE_FEE',
        description,
        amount: finalAmount,
        pendingAmount: finalAmount,
        dueDate: new Date(),
        status: StatusCharge.PENDING,
        membershipCharges: {
          create: {
            type: TypeMembershipCharge.LATE_FEE,
            playerMembershipId: membershipChargeRelation.playerMembershipId,
            createdByCron: false,
          },
        },
      });

      return {
        message: 'Recargo por mora aplicado exitosamente.',
        data: newCharge,
      };
    });
  }

  /**
   * Función pura para calcular matemáticamente la mora.
   */
  public calculateLateFee(
    baseCharge: ChargeWithLateFeeRelations,
    evaluationDate: Date = DateUtils.getEndOfLocalDayInUTC(new Date()),
  ) {
    const membershipChargeRelation = baseCharge.membershipCharges[0];
    if (!membershipChargeRelation) {
      return {
        baseChargeId: baseCharge.id,
        elapsedDays: 0,
        penaltyDays: 0,
        lateFeePerDay: 0,
        totalLateFeeAmount: 0,
      };
    }

    const teamSeason = membershipChargeRelation.playerMembership?.teamSeason;
    const playerMembership = membershipChargeRelation.playerMembership;
    
    return this.calculateLateFeePure(
      baseCharge.id,
      baseCharge.dueDate,
      teamSeason as any,
      playerMembership as any,
      evaluationDate
    );
  }

  /**
   * Pure function to calculate late fee for historical preview and real execution.
   */
  public calculateLateFeePure(
    baseChargeId: string,
    chargeDueDate: Date,
    teamSeason: any,
    playerMembership: any,
    evaluationDate: Date = DateUtils.getEndOfLocalDayInUTC(new Date()),
  ) {

    if (
      !teamSeason ||
      !teamSeason.billingConfig?.lateFeeEnabled ||
      teamSeason.billingConfig?.isEngineActive === false
    ) {
      return {
        baseChargeId,
        elapsedDays: 0,
        penaltyDays: 0,
        lateFeePerDay: 0,
        totalLateFeeAmount: 0,
      };
    }

    const dueDate = DateUtils.getEndOfLocalDayInUTC(chargeDueDate);
    const teamSeasonPauses = teamSeason.teamSeasonPauses || [];
    const individualPauses = playerMembership?.pauses || [];
    const allPauses = [...teamSeasonPauses, ...individualPauses];
    let pausedDays = 0;

    if (allPauses.length > 0) {
      const intervals = allPauses
        .map((p) => {
          const pStart = DateUtils.getEndOfLocalDayInUTC(p.startDate);
          const pEnd = DateUtils.getEndOfLocalDayInUTC(p.endDate);
          return {
            start: pStart < dueDate ? dueDate.getTime() : pStart.getTime(),
            end:
              pEnd > evaluationDate ? evaluationDate.getTime() : pEnd.getTime(),
          };
        })
        .filter((i) => i.start <= i.end);

      if (intervals.length > 0) {
        intervals.sort((a, b) => a.start - b.start);
        const merged = [intervals[0]];
        for (let i = 1; i < intervals.length; i++) {
          const current = intervals[i];
          const last = merged[merged.length - 1];
          if (current.start <= last.end) {
            last.end = Math.max(last.end, current.end);
          } else {
            merged.push(current);
          }
        }

        for (const m of merged) {
          pausedDays +=
            Math.round((m.end - m.start) / (1000 * 60 * 60 * 24)) + 1;
        }
      }
    }

    const elapsedDays = Math.max(
      0,
      this.calculateElapsedDays(dueDate, evaluationDate) - pausedDays,
    );
    const graceDays = Number(teamSeason.billingConfig?.graceDays || 0);

    if (elapsedDays <= graceDays) {
      return {
        baseChargeId,
        elapsedDays,
        penaltyDays: 0,
        lateFeePerDay: Number(teamSeason.billingConfig?.lateFeePerDay || 0),
        totalLateFeeAmount: 0,
      };
    }

    const penaltyDays = elapsedDays - graceDays;
    const lateFeePerDay = Number(teamSeason.billingConfig?.lateFeePerDay || 0);
    const totalLateFeeAmount = penaltyDays * lateFeePerDay;

    return {
      baseChargeId,
      elapsedDays,
      penaltyDays,
      lateFeePerDay,
      totalLateFeeAmount,
    };
  }

  private calculateElapsedDays(dueDate: Date, evaluationDate: Date) {
    const diffTime = evaluationDate.getTime() - dueDate.getTime();
    return Math.round(diffTime / (1000 * 60 * 60 * 24));
  }
}
