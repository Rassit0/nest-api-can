import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma.service';
import {
  PlayerMembershipWithRelations,
  calculateRegistrationFee,
  calculateSinglePaymentFee,
} from '../membership-financial.calculator';
import {
  formatDiscountsDescription,
  extractDiscountReason,
} from '../membership-billing.utils';
import { simulateAllCycles, SimulatedCycle } from '../membership-cycles.engine';
import { MembershipChargeFactory } from '../membership-charge.factory';
import {
  PlayerMembershipStatus,
  StatusCharge,
  TypeMembershipCharge,
} from 'src/generated/prisma/client';
import { CycleBatch } from '../interfaces/membership-charge.types';
import { DateUtils } from 'src/utils/date.utils';
import { MembershipLateFeeService } from '../../membership-late-fee/membership-late-fee.service';
import { MembershipChargeRepository } from '../repositories/membership-charge.repository';
import { MembershipRepository } from '../repositories/membership.repository';

export interface PendingMembershipChargePreview {
  membershipId: string;
  type: TypeMembershipCharge;
  description: string;
  dueDate: Date;
  amount: number;
  billingYear: number | null;
  billingMonth: number | null;
  billingCycle: number | null;
  membershipStatus: PlayerMembershipStatus;
}

export interface MembershipPendingChargesPreview {
  membershipId: string;
  pendingCharges: PendingMembershipChargePreview[];
  skipReason: string | null;
}

@Injectable()
export class MembershipGenerationService {
  private readonly logger = new Logger(MembershipGenerationService.name);

  constructor(
    private readonly membershipRepo: MembershipRepository,
    private readonly chargeRepo: MembershipChargeRepository,
    private readonly lateFeeService: MembershipLateFeeService,
  ) {}

  public async ensureMembershipCharges(
    tx: Prisma.TransactionClient,
    membership: PlayerMembershipWithRelations,
    evaluationDate: Date,
    options?: {
      chargeRegistration?: boolean;
      skipCurrentMonthRecurringFee?: boolean;
      skipInlineLateFee?: boolean;
    },
  ): Promise<string[]> {
    const chargeIds: string[] = [];
    const shouldChargeRegistration =
      options?.chargeRegistration !== undefined
        ? options.chargeRegistration
        : !membership.isMigrated || membership.chargeRegistrationOnMigration;

    if (shouldChargeRegistration) {
      const regId = await this.ensureRegistrationCharge(tx, membership, options);
      if (regId) chargeIds.push(regId);
    }
    const recIds = await this.ensureRecurringCharges(
      tx,
      membership,
      evaluationDate,
      options,
    );
    chargeIds.push(...recIds);
    return chargeIds;
  }

  public async ensureRegistrationCharge(
    tx: Prisma.TransactionClient,
    membership: PlayerMembershipWithRelations,
    options?: {
      skipInlineLateFee?: boolean;
    },
  ): Promise<string | null> {
    const startYear = membership.startedAt.getUTCFullYear();
    const startMonth = membership.startedAt.getUTCMonth() + 1;

    const exists = await this.chargeRepo.checkRegistrationChargeExists(
      tx,
      membership.id,
      startYear,
      startMonth,
    );
    if (exists) return null;

    const { baseAmount, netAmount, adjustmentAmount, appliedDiscounts } =
      calculateRegistrationFee(membership);
    if (baseAmount <= 0) return null;

    const disciplineName = membership.teamSeason.team?.club?.discipline?.name || 'Disciplina';
    const teamName = membership.teamSeason.team?.name || 'Equipo';
    const seasonName = membership.teamSeason.season.name;
    const categoryName = membership.teamSeasonCategories?.category?.name || 'Categoría';

    const description = `Inscripción - Equipo de ${disciplineName} (${teamName}, ${categoryName} - ${seasonName})` + formatDiscountsDescription(appliedDiscounts);
    const charge = await tx.charge.create({
      data: MembershipChargeFactory.buildRegistrationChargePayload(
        membership.id,
        baseAmount,
        adjustmentAmount,
        description,
        membership.startedAt,
        extractDiscountReason(appliedDiscounts),
      ),
    });

    // Generate late fee if applicable
    if (!options?.skipInlineLateFee) {
      const evaluationDate = DateUtils.getEndOfLocalDayInUTC(new Date());
      const lateFeePreview = this.lateFeeService.calculateLateFeePure(
        charge.id,
        charge.dueDate,
        membership.teamSeason as any,
        membership as any,
        evaluationDate,
      );

      if (lateFeePreview.totalLateFeeAmount > 0) {
        await tx.charge.create({
          data: {
            parentChargeId: charge.id,
            chargeCategory: 'LATE_FEE',
            description: `Mora sobre: ${charge.description} (${lateFeePreview.penaltyDays} días de retraso)`,
            amount: lateFeePreview.totalLateFeeAmount,
            pendingAmount: lateFeePreview.totalLateFeeAmount,
            dueDate: evaluationDate,
            status: StatusCharge.PENDING,
            membershipCharges: {
              create: {
                type: TypeMembershipCharge.LATE_FEE,
                playerMembershipId: membership.id,
                createdByCron: false,
              },
            },
          },
        });
      }
    }

    return charge.id;
  }

  public async ensureRecurringCharges(
    tx: Prisma.TransactionClient,
    membership: PlayerMembershipWithRelations,
    evaluationDate: Date,
    options?: {
      skipCurrentMonthRecurringFee?: boolean;
      skipInlineLateFee?: boolean;
    },
  ): Promise<string[]> {
    const allCycles = simulateAllCycles(membership);
    const generationDate = this.resolveGenerationPointer(
      membership,
      allCycles,
      evaluationDate,
      options,
    );
    let nextPointer: Date | null = generationDate;

    if (
      !generationDate &&
      membership.isMigrated &&
      membership.nextRecurringChargeGenerationDate !== null
    ) {
      await this.membershipRepo.updateNextGenerationPointer(
        tx,
        membership.id,
        membership.nextRecurringChargeGenerationDate,
        null,
      );
      return [];
    }

    const isSeasonFeeOnly =
      membership.teamSeason.billingConfig?.billingType === 'SINGLE_ONLY' ||
      (membership.teamSeason.billingConfig?.billingType === 'BOTH' &&
        membership.paymentPlan?.isSinglePayment === true);
    const isFullPaymentPlan = membership.paymentPlan?.isSinglePayment === true;

    const generatedIds: string[] = [];

    if (isSeasonFeeOnly) {
      const spId = await this.processSinglePaymentGeneration(
        tx,
        membership,
        allCycles,
        options,
      );
      if (spId) generatedIds.push(spId);
    } else {
      const billingFrequency =
        membership.teamSeason.billingConfig?.billingFrequency || 'MONTHLY';
      const existingChargesSet = await this.fetchExistingChargesSet(
        tx,
        membership.id,
        billingFrequency,
      );

      // Si es pago completo, generamos todos los ciclos ignorando evaluationDate
      const evalDateToUse = isFullPaymentPlan
        ? DateUtils.getEndOfUTCDay(membership.teamSeason.season.endDate)
        : evaluationDate;

      if (generationDate) {
        const { nextPointer: calcPointer, chargeIds } = await this.processRecurringGeneration(
          tx,
          membership,
          allCycles,
          generationDate,
          evalDateToUse,
          existingChargesSet,
          options,
        );
        generatedIds.push(...chargeIds);
        nextPointer = calcPointer;
      }
    }

    await this.membershipRepo.updateNextGenerationPointer(
      tx,
      membership.id,
      membership.nextRecurringChargeGenerationDate,
      nextPointer,
    );
    return generatedIds;
  }

  public async generateAdvanceCharges(
    tx: Prisma.TransactionClient,
    membership: PlayerMembershipWithRelations,
    cyclesToGenerate: SimulatedCycle[],
    existingChargesSet?: Set<string>,
  ): Promise<string[]> {
    const { lastGeneratedCycle, chargeIds } = await this.createRecurringChargesFromCycles(
      tx,
      membership,
      cyclesToGenerate,
      existingChargesSet,
    );

    if (lastGeneratedCycle) {
      const nextPointer = this.calculateNextGenerationPointer(
        membership,
        lastGeneratedCycle.nextDueDate,
      );
      await this.membershipRepo.updateNextGenerationPointer(
        tx,
        membership.id,
        membership.nextRecurringChargeGenerationDate,
        nextPointer,
      );
    }
    return chargeIds;
  }

  private async processSinglePaymentGeneration(
    tx: Prisma.TransactionClient,
    membership: PlayerMembershipWithRelations,
    allCycles: SimulatedCycle[],
    options?: {
      skipInlineLateFee?: boolean;
    },
  ): Promise<string | null> {
    if (membership.isMigrated) {
      await this.membershipRepo.updateNextGenerationPointer(
        tx,
        membership.id,
        membership.nextRecurringChargeGenerationDate,
        null,
      );
      return null;
    }

    const startBillingYear = membership.startedAt.getUTCFullYear();
    const startBillingMonth = membership.startedAt.getUTCMonth() + 1;

    const exists = await this.chargeRepo.checkSeasonChargeExists(
      tx,
      membership.id,
      startBillingYear,
      startBillingMonth,
    );

    if (!exists) {
      let singlePaymentBaseAmount = 0;
      let singlePaymentDiscountPercent = 0;

      for (const cycle of allCycles) {
        singlePaymentBaseAmount += cycle.baseAmount;
        singlePaymentDiscountPercent = cycle.discountPercent;
      }

      const singlePayment = calculateSinglePaymentFee(
        membership,
        singlePaymentBaseAmount,
        singlePaymentDiscountPercent,
      );
      if (singlePayment.hasSinglePaymentAmount) {
        const disciplineName = membership.teamSeason.team?.club?.discipline?.name || 'Disciplina';
        const teamName = membership.teamSeason.team?.name || 'Equipo';
        const seasonName = membership.teamSeason.season.name;
        const categoryName = membership.teamSeasonCategories?.category?.name || 'Categoría';

        const description = `${singlePayment.description} - Equipo de ${disciplineName} (${teamName}, ${categoryName} - ${seasonName})`;
        const charge = await tx.charge.create({
          data: MembershipChargeFactory.buildSeasonChargePayload(
            membership.id,
            singlePayment.baseAmount,
            singlePayment.adjustmentAmount,
            description,
            membership.startedAt,
            startBillingYear,
            startBillingMonth,
            extractDiscountReason(singlePayment.appliedDiscounts),
          ),
        });

        // Generate late fee if applicable
        if (!options?.skipInlineLateFee) {
          const evaluationDate = DateUtils.getEndOfLocalDayInUTC(new Date());
          const lateFeePreview = this.lateFeeService.calculateLateFeePure(
            charge.id,
            charge.dueDate,
            membership.teamSeason as any,
            membership as any,
            evaluationDate,
          );

          if (lateFeePreview.totalLateFeeAmount > 0) {
            await tx.charge.create({
              data: {
                parentChargeId: charge.id,
                chargeCategory: 'LATE_FEE',
                description: `Mora sobre: ${charge.description} (${lateFeePreview.penaltyDays} días de retraso)`,
                amount: lateFeePreview.totalLateFeeAmount,
                pendingAmount: lateFeePreview.totalLateFeeAmount,
                dueDate: evaluationDate,
                status: StatusCharge.PENDING,
                membershipCharges: {
                  create: {
                    type: TypeMembershipCharge.LATE_FEE,
                    playerMembershipId: membership.id,
                    createdByCron: false,
                  },
                },
              },
            });
          }
        }

        return charge.id;
      }
    }
    return null;
  }

  private async processRecurringGeneration(
    tx: Prisma.TransactionClient,
    membership: PlayerMembershipWithRelations,
    allCycles: SimulatedCycle[],
    generationDate: Date,
    evaluationDate: Date,
    existingChargesSet: Set<string>,
    options?: {
      skipCurrentMonthRecurringFee?: boolean;
      skipInlineLateFee?: boolean;
    },
  ): Promise<{ nextPointer: Date | null; chargeIds: string[] }> {
    let nextPointer: Date | null = generationDate;
    const chargeIds: string[] = [];

    const ungeneratedCycles = allCycles.filter(
      (cycle) =>
        !this.isCycleGenerated(cycle, existingChargesSet, membership, options),
    );

    const validStartingCycles = ungeneratedCycles.filter((c) => {
      let cycleGenDate = this.calculateNextGenerationPointer(
        membership,
        c.dueDate,
      );
      // Removed cycleGenDate override to allow generation if within the generation window
      return cycleGenDate && cycleGenDate <= evaluationDate;
    });

    if (validStartingCycles.length === 0) {
      if (
        membership.isMigrated ||
        generationDate > membership.startedAt ||
        options?.skipCurrentMonthRecurringFee
      ) {
        let tempPointer = new Date(membership.startedAt);
        for (const cycle of allCycles) {
          if (tempPointer >= generationDate) break;
          const cycleGenDate = this.calculateNextGenerationPointer(
            membership,
            cycle.dueDate,
          );
          if (cycleGenDate) tempPointer = cycleGenDate;
        }
      }
      return { nextPointer, chargeIds };
    }

    let currentIndex = ungeneratedCycles.indexOf(validStartingCycles[0]);
    if (currentIndex === -1) return { nextPointer, chargeIds };

    const advanceCycles = Math.max(
      1,
      membership.paymentPlan?.advanceCycles || 1,
    );
    const seasonEnd = DateUtils.getEndOfUTCDay(
      membership.teamSeason.season.endDate,
    );

    while (currentIndex < ungeneratedCycles.length) {
      const cycle = ungeneratedCycles[currentIndex];
      let cycleGenDate = this.calculateNextGenerationPointer(
        membership,
        cycle.dueDate,
      );
      // Removed cycleGenDate override to allow generation if within the generation window

      if (!cycleGenDate || cycleGenDate > evaluationDate) {
        break;
      }

      const currentBatchAdvanceCycles =
        cycle.cycleCounter <= advanceCycles
          ? advanceCycles - cycle.cycleCounter + 1
          : 1;
      const batch = this.chunkCyclesByAdvanceConfiguration(
        ungeneratedCycles,
        currentIndex,
        currentBatchAdvanceCycles,
        seasonEnd,
      );
      if (batch.cycles.length > 0) {
        const { chargeIds: batchIds } = await this.createRecurringChargesFromCycles(
          tx,
          membership,
          batch.cycles,
          existingChargesSet,
          batch.groupDueDate,
          options,
        );
        chargeIds.push(...batchIds);

        nextPointer = this.calculateNextGenerationPointer(
          membership,
          batch.lastCycleNextDueDate,
        );
      } else {
        nextPointer = null;
      }

      currentIndex += batch.cycles.length > 0 ? batch.cycles.length : 1;
    }

    return { nextPointer, chargeIds };
  }

  private chunkCyclesByAdvanceConfiguration(
    ungeneratedCycles: SimulatedCycle[],
    startIndex: number,
    advanceCycles: number,
    seasonEnd: Date,
  ): CycleBatch {
    const cycles: SimulatedCycle[] = [];
    const firstCycle = ungeneratedCycles[startIndex];

    if (!firstCycle)
      return {
        cycles: [],
        groupDueDate: new Date(),
        lastCycleNextDueDate: new Date(),
      };

    let lastNextDueDate = firstCycle.nextDueDate;

    for (let i = 0; i < advanceCycles; i++) {
      const c = ungeneratedCycles[startIndex + i];
      if (!c) break;
      if (i > 0 && c.dueDate > seasonEnd) break;

      cycles.push(c);
      lastNextDueDate = c.nextDueDate;
      if (c.nextDueDate > seasonEnd) break;
    }

    return {
      cycles,
      groupDueDate: firstCycle.dueDate,
      lastCycleNextDueDate: lastNextDueDate,
    };
  }

  public async fetchExistingChargesSet(
    tx: Prisma.TransactionClient | PrismaService,
    membershipId: string,
    billingFrequency: string,
  ): Promise<Set<string>> {
    const existing = await this.chargeRepo.fetchExistingCharges(
      tx,
      membershipId,
      [TypeMembershipCharge.RECURRING_FEE],
    );
    return new Set(
      existing.map(
        (c) =>
          `${c.billingYear}-${c.billingMonth}-${billingFrequency === 'MONTHLY' ? 'NONE' : c.billingCycle}`,
      ),
    );
  }

  public isCycleGenerated(
    cycle: SimulatedCycle,
    existingChargesSet: Set<string>,
    membership: PlayerMembershipWithRelations,
    options?: {
      skipCurrentMonthRecurringFee?: boolean;
    },
  ): boolean {
    const freq =
      membership.teamSeason.billingConfig?.billingFrequency || 'MONTHLY';
    const chargeKey = `${cycle.billingYear}-${cycle.billingMonth}-${freq === 'MONTHLY' ? 'NONE' : cycle.billingCycle}`;

    if (existingChargesSet.has(chargeKey)) return true;

    const shouldSkipCurrentMonth =
      (membership.isMigrated && !membership.chargeCurrentMonthOnMigration) ||
      options?.skipCurrentMonthRecurringFee;

    if (shouldSkipCurrentMonth) {
      const startYear = membership.startedAt.getUTCFullYear();
      const startMonth = membership.startedAt.getUTCMonth() + 1;
      if (
        cycle.billingYear < startYear ||
        (cycle.billingYear === startYear && cycle.billingMonth <= startMonth)
      ) {
        return true;
      }
    }

    return false;
  }

  public calculateNextGenerationPointer(
    membership: PlayerMembershipWithRelations,
    lastNextDueDate: Date,
  ): Date | null {
    const seasonEnd = DateUtils.getEndOfUTCDay(
      membership.teamSeason.season.endDate,
    );
    if (lastNextDueDate > seasonEnd) return null;

    const nextGenerationDate = new Date(lastNextDueDate);
    nextGenerationDate.setUTCDate(
      nextGenerationDate.getUTCDate() -
        (membership.teamSeason.billingConfig?.chargeGenerationDaysBefore || 7),
    );
    return nextGenerationDate;
  }

  public resolveGenerationPointer(
    membership: PlayerMembershipWithRelations,
    allCycles: SimulatedCycle[],
    evaluationDate: Date,
    options?: {
      skipCurrentMonthRecurringFee?: boolean;
    },
  ): Date | null {
    if (membership.nextRecurringChargeGenerationDate)
      return membership.nextRecurringChargeGenerationDate;
    if (
      (!membership.isMigrated || membership.chargeCurrentMonthOnMigration) &&
      !options?.skipCurrentMonthRecurringFee
    )
      return new Date(membership.startedAt);

    let tempPointer = new Date(membership.startedAt);
    const startYear = membership.startedAt.getUTCFullYear();
    const startMonth = membership.startedAt.getUTCMonth() + 1;

    for (const cycle of allCycles) {
      // Para membresías migradas o reingresos en el mismo mes donde se omite cuota actual,
      // asumimos que el mes actual (el mes de startedAt) y anteriores ya fueron pagados.
      const isCycleFromPastOrCurrentMonth =
        cycle.billingYear < startYear ||
        (cycle.billingYear === startYear && cycle.billingMonth <= startMonth);

      if (isCycleFromPastOrCurrentMonth) {
        const nextGenerationDate = this.calculateNextGenerationPointer(
          membership,
          cycle.nextDueDate,
        );
        if (!nextGenerationDate) {
          tempPointer = new Date(0);
          break;
        }
        tempPointer = nextGenerationDate;
      } else {
        break;
      }
    }
    return tempPointer.getTime() === 0 ? null : tempPointer;
  }

  public async createRecurringChargesFromCycles(
    tx: Prisma.TransactionClient | PrismaService,
    membership: PlayerMembershipWithRelations,
    cycles: SimulatedCycle[],
    existingChargesSet?: Set<string>,
    groupDueDate?: Date,
    options?: {
      skipInlineLateFee?: boolean;
    },
  ): Promise<{ lastGeneratedCycle: SimulatedCycle | null; count: number; chargeIds: string[] }> {
    const billingFrequency =
      membership.teamSeason.billingConfig?.billingFrequency || 'MONTHLY';
    let lastGeneratedCycle: SimulatedCycle | null = null;
    let count = 0;
    const chargeIds: string[] = [];

    for (const cycle of cycles) {
      if (cycle.netAmount >= 0) {
        const charge = await tx.charge.create({
          data: MembershipChargeFactory.buildRecurringChargePayload(
            membership.id,
            cycle.baseAmount,
            cycle.adjustmentAmount,
            cycle.description,
            groupDueDate || cycle.dueDate,
            cycle.billingYear,
            cycle.billingMonth,
            billingFrequency === 'MONTHLY' ? null : cycle.billingCycle,
            extractDiscountReason(cycle.appliedDiscounts),
          ),
        });

        // Generate late fee if applicable
        if (!options?.skipInlineLateFee) {
          const evaluationDate = DateUtils.getEndOfLocalDayInUTC(new Date());
          const lateFeePreview = this.lateFeeService.calculateLateFeePure(
            charge.id,
            charge.dueDate,
            membership.teamSeason as any,
            membership as any,
            evaluationDate,
          );

          if (lateFeePreview.totalLateFeeAmount > 0) {
            await tx.charge.create({
              data: {
                parentChargeId: charge.id,
                chargeCategory: 'LATE_FEE',
                description: `Mora sobre: ${charge.description} (${lateFeePreview.penaltyDays} días de retraso)`,
                amount: lateFeePreview.totalLateFeeAmount,
                pendingAmount: lateFeePreview.totalLateFeeAmount,
                dueDate: evaluationDate,
                status: StatusCharge.PENDING,
                membershipCharges: {
                  create: {
                    type: TypeMembershipCharge.LATE_FEE,
                    playerMembershipId: membership.id,
                    createdByCron: false,
                  },
                },
              },
            });
          }
        }

        chargeIds.push(charge.id);
        if (existingChargesSet) {
          existingChargesSet.add(
            `${cycle.billingYear}-${cycle.billingMonth}-${billingFrequency === 'MONTHLY' ? 'NONE' : cycle.billingCycle}`,
          );
        }
      }
      lastGeneratedCycle = cycle;
      count++;
    }

    return { lastGeneratedCycle, count, chargeIds };
  }

  public async findNextUngeneratedCycles(
    tx: Prisma.TransactionClient | PrismaService,
    membership: PlayerMembershipWithRelations,
    quantity: number,
  ): Promise<SimulatedCycle[]> {
    const billingFrequency =
      membership.teamSeason.billingConfig?.billingFrequency || 'MONTHLY';
    const allCycles = simulateAllCycles(membership);
    const existingChargesSet = await this.fetchExistingChargesSet(
      tx,
      membership.id,
      billingFrequency,
    );

    const nextCycles: SimulatedCycle[] = [];
    for (const cycle of allCycles) {
      if (!this.isCycleGenerated(cycle, existingChargesSet, membership)) {
        nextCycles.push(cycle);
        if (nextCycles.length === quantity) break;
      }
    }

    return nextCycles;
  }

  /**
   * Simula en modo de solo lectura (CERO escrituras en base de datos) los cargos
   * exigibles pendientes de generación para una membresía, reutilizando exactamente
   * las mismas reglas del motor de facturación (`ensureMembershipCharges`).
   */
  public async previewPendingCharges(
    tx: Prisma.TransactionClient | PrismaService,
    membership: PlayerMembershipWithRelations,
    evaluationDate: Date,
    options?: {
      chargeRegistration?: boolean;
      skipCurrentMonthRecurringFee?: boolean;
    },
  ): Promise<MembershipPendingChargesPreview> {
    if (
      membership.status === PlayerMembershipStatus.WITHDRAWN ||
      membership.status === PlayerMembershipStatus.FINISHED
    ) {
      if (
        !membership.nextRecurringChargeGenerationDate ||
        membership.nextRecurringChargeGenerationDate > evaluationDate
      ) {
        return {
          membershipId: membership.id,
          pendingCharges: [],
          skipReason:
            'Membresía finalizada o retirada sin ciclos pendientes exigibles',
        };
      }
    }

    const pendingCharges: PendingMembershipChargePreview[] = [];

    // 1. Evaluar inscripción pendiente
    const shouldChargeRegistration =
      options?.chargeRegistration !== undefined
        ? options.chargeRegistration
        : !membership.isMigrated || membership.chargeRegistrationOnMigration;

    if (shouldChargeRegistration) {
      const startYear = membership.startedAt.getUTCFullYear();
      const startMonth = membership.startedAt.getUTCMonth() + 1;
      const exists = await this.chargeRepo.checkRegistrationChargeExists(
        tx,
        membership.id,
        startYear,
        startMonth,
      );

      if (!exists) {
        const { baseAmount, netAmount, appliedDiscounts } =
          calculateRegistrationFee(membership);
        if (baseAmount > 0) {
          const disciplineName =
            membership.teamSeason.team?.club?.discipline?.name || 'Disciplina';
          const teamName = membership.teamSeason.team?.name || 'Equipo';
          const seasonName = membership.teamSeason.season.name;
          const categoryName =
            membership.teamSeasonCategories?.category?.name || 'Categoría';

          pendingCharges.push({
            membershipId: membership.id,
            type: TypeMembershipCharge.REGISTRATION,
            description:
              `Inscripción - Equipo de ${disciplineName} (${teamName}, ${categoryName} - ${seasonName})` +
              formatDiscountsDescription(appliedDiscounts),
            dueDate: membership.startedAt,
            amount: netAmount,
            billingYear: startYear,
            billingMonth: startMonth,
            billingCycle: null,
            membershipStatus: membership.status,
          });
        }
      }
    }

    // 2. Evaluar ciclos de temporada o recurrentes
    const allCycles = simulateAllCycles(membership);
    const generationDate = this.resolveGenerationPointer(
      membership,
      allCycles,
      evaluationDate,
      options,
    );

    if (
      !generationDate &&
      membership.isMigrated &&
      membership.nextRecurringChargeGenerationDate !== null
    ) {
      return {
        membershipId: membership.id,
        pendingCharges,
        skipReason:
          pendingCharges.length > 0
            ? null
            : 'Membresía migrada sin ciclos recurrentes pendientes',
      };
    }

    const isSeasonFeeOnly =
      membership.teamSeason.billingConfig?.billingType === 'SINGLE_ONLY' ||
      (membership.teamSeason.billingConfig?.billingType === 'BOTH' &&
        membership.paymentPlan?.isSinglePayment === true);
    const isFullPaymentPlan = membership.paymentPlan?.isSinglePayment === true;

    if (isSeasonFeeOnly) {
      if (!membership.isMigrated) {
        const startBillingYear = membership.startedAt.getUTCFullYear();
        const startBillingMonth = membership.startedAt.getUTCMonth() + 1;
        const exists = await this.chargeRepo.checkSeasonChargeExists(
          tx,
          membership.id,
          startBillingYear,
          startBillingMonth,
        );

        if (!exists) {
          let singlePaymentBaseAmount = 0;
          let singlePaymentDiscountPercent = 0;
          for (const cycle of allCycles) {
            singlePaymentBaseAmount += cycle.baseAmount;
            singlePaymentDiscountPercent = cycle.discountPercent;
          }

          const singlePayment = calculateSinglePaymentFee(
            membership,
            singlePaymentBaseAmount,
            singlePaymentDiscountPercent,
          );

          if (singlePayment.hasSinglePaymentAmount) {
            const disciplineName =
              membership.teamSeason.team?.club?.discipline?.name ||
              'Disciplina';
            const teamName = membership.teamSeason.team?.name || 'Equipo';
            const seasonName = membership.teamSeason.season.name;
            const categoryName =
              membership.teamSeasonCategories?.category?.name || 'Categoría';

            pendingCharges.push({
              membershipId: membership.id,
              type: TypeMembershipCharge.SEASON_FEE,
              description: `${singlePayment.description} - Equipo de ${disciplineName} (${teamName}, ${categoryName} - ${seasonName})`,
              dueDate: membership.startedAt,
              amount: singlePayment.netAmount,
              billingYear: startBillingYear,
              billingMonth: startBillingMonth,
              billingCycle: null,
              membershipStatus: membership.status,
            });
          }
        }
      }

      return {
        membershipId: membership.id,
        pendingCharges,
        skipReason:
          pendingCharges.length > 0
            ? null
            : 'Cargo de temporada ya generado o no aplicable',
      };
    }

    const billingFrequency =
      membership.teamSeason.billingConfig?.billingFrequency || 'MONTHLY';
    const existingChargesSet = await this.fetchExistingChargesSet(
      tx,
      membership.id,
      billingFrequency,
    );

    const evalDateToUse = isFullPaymentPlan
      ? DateUtils.getEndOfUTCDay(membership.teamSeason.season.endDate)
      : evaluationDate;

    const ungeneratedCycles = allCycles.filter(
      (cycle) =>
        !this.isCycleGenerated(cycle, existingChargesSet, membership, options),
    );

    if (generationDate && ungeneratedCycles.length > 0) {
      const validStartingCycles = ungeneratedCycles.filter((c) => {
        const cycleGenDate = this.calculateNextGenerationPointer(
          membership,
          c.dueDate,
        );
        return cycleGenDate && cycleGenDate <= evalDateToUse;
      });

      if (validStartingCycles.length > 0) {
        let currentIndex = ungeneratedCycles.indexOf(validStartingCycles[0]);
        const advanceCycles = Math.max(
          1,
          membership.paymentPlan?.advanceCycles || 1,
        );
        const seasonEnd = DateUtils.getEndOfUTCDay(
          membership.teamSeason.season.endDate,
        );

        while (currentIndex !== -1 && currentIndex < ungeneratedCycles.length) {
          const cycle = ungeneratedCycles[currentIndex];
          const cycleGenDate = this.calculateNextGenerationPointer(
            membership,
            cycle.dueDate,
          );
          if (!cycleGenDate || cycleGenDate > evalDateToUse) {
            break;
          }

          const currentBatchAdvanceCycles =
            cycle.cycleCounter <= advanceCycles
              ? advanceCycles - cycle.cycleCounter + 1
              : 1;
          const batch = this.chunkCyclesByAdvanceConfiguration(
            ungeneratedCycles,
            currentIndex,
            currentBatchAdvanceCycles,
            seasonEnd,
          );

          for (const batchCycle of batch.cycles) {
            if (batchCycle.netAmount >= 0) {
              pendingCharges.push({
                membershipId: membership.id,
                type: TypeMembershipCharge.RECURRING_FEE,
                description: batchCycle.description,
                dueDate: batch.groupDueDate || batchCycle.dueDate,
                amount: batchCycle.netAmount,
                billingYear: batchCycle.billingYear,
                billingMonth: batchCycle.billingMonth,
                billingCycle:
                  billingFrequency === 'MONTHLY'
                    ? null
                    : batchCycle.billingCycle,
                membershipStatus: membership.status,
              });
            }
          }

          currentIndex += batch.cycles.length > 0 ? batch.cycles.length : 1;
        }
      }
    }

    if (pendingCharges.length > 0) {
      return {
        membershipId: membership.id,
        pendingCharges,
        skipReason: null,
      };
    }

    if (allCycles.length === 0) {
      return {
        membershipId: membership.id,
        pendingCharges: [],
        skipReason: 'Sin ciclos de facturación aplicables',
      };
    }

    if (ungeneratedCycles.length === 0) {
      return {
        membershipId: membership.id,
        pendingCharges: [],
        skipReason: 'Cargos del período ya generados',
      };
    }

    return {
      membershipId: membership.id,
      pendingCharges: [],
      skipReason: 'Próximo ciclo aún no exigible',
    };
  }
}
