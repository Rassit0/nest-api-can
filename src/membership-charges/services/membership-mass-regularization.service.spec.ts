import { Test, TestingModule } from '@nestjs/testing';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import {
  PlayerMembershipStatus,
  Prisma,
  StatusCharge,
  TypeMembershipCharge,
} from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma.service';
import { MembershipMassRegularizationService } from './membership-mass-regularization.service';
import { MembershipGenerationService } from './membership-generation.service';
import { MembershipRepository } from '../repositories/membership.repository';
import { MembershipChargeRepository } from '../repositories/membership-charge.repository';
import { MembershipChargesService } from '../membership-charges.service';
import { MembershipChargesController } from '../membership-charges.controller';
import { MembershipLateFeeService } from '../../membership-late-fee/membership-late-fee.service';
import { LateFeeRepository } from '../../membership-late-fee/repositories/late-fee.repository';
import { UserRoleGuard } from '../../auth/guards/user-role/user-role.guard';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';

const buildMembership = (overrides: Record<string, any> = {}) =>
  ({
    id: 'mem-1',
    status: PlayerMembershipStatus.ACTIVE,
    startedAt: new Date('2026-01-01T00:00:00.000Z'),
    endedAt: null,
    isMigrated: false,
    nextRecurringChargeGenerationDate: new Date('2026-01-01T00:00:00.000Z'),
    pauses: [],
    membershipDiscounts: [],
    paymentPlan: {
      id: 'plan-1',
      isSinglePayment: false,
      advanceCycles: 1,
      promotionalCycles: 0,
      recurringDiscountPercent: 0,
      registrationDiscountPercent: 0,
      advanceCyclesDiscountPercent: 0,
      seasonFeeDiscountPercent: 0,
    },
    teamSeason: {
      id: 'ts-1',
      status: 'ACTIVE',
      season: {
        id: 'season-1',
        name: 'Temporada 2026',
        status: 'ACTIVE',
        startDate: new Date('2026-01-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T23:59:59.999Z'),
      },
      billingConfig: {
        isEngineActive: true,
        billingType: 'RECURRING_ONLY',
        billingFrequency: 'MONTHLY',
        billingDay: 1,
        registrationFee: 0,
        recurringFee: 100,
        seasonFee: 0,
        chargeGenerationDaysBefore: 5,
        prorateFirstRecurringFee: false,
        prorateLastRecurringFee: false,
        lateFeeEnabled: true,
        graceDays: 5,
        lateFeePerDay: 10,
      },
      teamSeasonPauses: [],
      team: {
        name: 'Sub-18',
        club: { discipline: { name: 'Básquetbol' } },
      },
    },
    teamSeasonCategories: { category: { name: 'Juvenil' } },
    player: { personId: 'person-1' },
    ...overrides,
  }) as any;

describe('MembershipMassRegularizationService — Regularización Integral de Membresías y Mora', () => {
  let service: MembershipMassRegularizationService;
  let generationService: MembershipGenerationService;
  let lateFeeService: MembershipLateFeeService;
  let membershipRepo: jest.Mocked<MembershipRepository>;
  let chargeRepo: jest.Mocked<MembershipChargeRepository>;
  let lateFeeRepo: jest.Mocked<LateFeeRepository>;
  let membershipChargesService: jest.Mocked<MembershipChargesService>;
  let prismaMock: any;

  // Estado simulado en memoria para verificar idempotencia, persistencia y orden de pasos
  let createdChargesInMemory: Array<{
    id: string;
    dueDate: Date;
    amount: number;
    pendingAmount: number;
    status: StatusCharge;
    parentChargeId?: string | null;
    description: string;
    membershipId: string;
    type: TypeMembershipCharge;
    billingYear: number | null;
    billingMonth: number | null;
    billingCycle: number | null;
  }>;

  beforeEach(async () => {
    createdChargesInMemory = [];
    let chargeSeq = 1;

    prismaMock = {
      charge: {
        create: jest.fn(async ({ data }) => {
          const id = `chg-${chargeSeq++}`;
          const mc = data.membershipCharges?.create;
          const record = {
            id,
            dueDate: data.dueDate,
            amount: Number(data.amount),
            pendingAmount: Number(data.pendingAmount),
            status: data.status || StatusCharge.PENDING,
            parentChargeId: data.parentChargeId || null,
            description: data.description,
            membershipId: mc?.playerMembershipId || 'mem-1',
            type: mc?.type || TypeMembershipCharge.RECURRING_FEE,
            billingYear: mc?.billingYear ?? null,
            billingMonth: mc?.billingMonth ?? null,
            billingCycle: mc?.billingCycle ?? null,
          };
          createdChargesInMemory.push(record);
          return record;
        }),
      },
      $transaction: jest.fn(async (cb) => cb(prismaMock)),
    };

    const mockMembershipRepo = {
      getMembershipsForMassRegularization: jest.fn().mockResolvedValue([]),
      updateNextGenerationPointer: jest.fn().mockResolvedValue(undefined),
    };

    const mockChargeRepo = {
      fetchExistingCharges: jest.fn(async (_tx, membershipId, types) =>
        createdChargesInMemory
          .filter(
            (c) =>
              c.membershipId === membershipId && types.includes(c.type),
          )
          .map((c) => ({
            type: c.type,
            billingYear: c.billingYear,
            billingMonth: c.billingMonth,
            billingCycle: c.billingCycle,
          })),
      ),
      checkRegistrationChargeExists: jest.fn(async (_tx, membershipId, year, month) =>
        createdChargesInMemory.some(
          (c) =>
            c.membershipId === membershipId &&
            c.type === TypeMembershipCharge.REGISTRATION &&
            c.billingYear === year &&
            c.billingMonth === month,
        ),
      ),
      checkSeasonChargeExists: jest.fn().mockResolvedValue(false),
    };

    const mockLateFeeRepo = {
      findOverdueCharges: jest.fn().mockResolvedValue([]),
      findExistingLateFeeCharge: jest.fn().mockResolvedValue(null),
      findExistingLateFeeChargeReadOnly: jest.fn().mockResolvedValue(null),
      updateLateFeeCharge: jest.fn().mockResolvedValue(undefined),
      createLateFeeCharge: jest.fn(async (_tx, data) => {
        const created = { id: `lf-${chargeSeq++}`, ...data };
        createdChargesInMemory.push({
          id: created.id,
          dueDate: data.dueDate,
          amount: Number(data.amount),
          pendingAmount: Number(data.pendingAmount),
          status: StatusCharge.PENDING,
          parentChargeId: data.parentChargeId,
          description: data.description,
          membershipId: data.membershipCharges?.create?.playerMembershipId || 'mem-1',
          type: TypeMembershipCharge.LATE_FEE,
          billingYear: null,
          billingMonth: null,
          billingCycle: null,
        });
        return created;
      }),
    };

    let dailyLocked = false;
    const mockMembershipChargesService = {
      isDailyProcessing: jest.fn(() => dailyLocked),
      tryAcquireDailyLock: jest.fn(() => {
        if (dailyLocked) return false;
        dailyLocked = true;
        return true;
      }),
      releaseDailyLock: jest.fn(() => {
        dailyLocked = false;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MembershipMassRegularizationService,
        MembershipGenerationService,
        MembershipLateFeeService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: MembershipRepository, useValue: mockMembershipRepo },
        { provide: MembershipChargeRepository, useValue: mockChargeRepo },
        { provide: LateFeeRepository, useValue: mockLateFeeRepo },
        {
          provide: MembershipChargesService,
          useValue: mockMembershipChargesService,
        },
      ],
    }).compile();

    service = module.get(MembershipMassRegularizationService);
    generationService = module.get(MembershipGenerationService);
    lateFeeService = module.get(MembershipLateFeeService);
    membershipRepo = module.get(MembershipRepository);
    chargeRepo = module.get(MembershipChargeRepository);
    lateFeeRepo = module.get(LateFeeRepository);
    membershipChargesService = module.get(MembershipChargesService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('1. Membresía con ciclo pendiente y sin cargo: previsualiza sin escribir y luego genera cargo antes de evaluar mora', async () => {
    const evalDate = new Date('2026-01-15T23:59:59.999Z');
    const membership = buildMembership();
    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      membership,
    ]);

    // Previsualización: CERO escrituras en BD
    const preview = await service.previewMassRegularization(evalDate);
    expect(preview.mode).toBe('PREVIEW');
    expect(preview.membershipRegularization.evaluatedMemberships).toBe(1);
    expect(preview.membershipRegularization.pendingChargesDetected).toBe(1);
    expect(preview.membershipRegularization.chargesToGenerate).toBe(1);
    expect(preview.membershipRegularization.chargesGenerated).toBe(0);
    expect(preview.lateFeeRegularization.lateFeesDetected).toBe(1);
    expect(preview.lateFeeRegularization.lateFeesRegularized).toBe(0);
    expect(prismaMock.charge.create).not.toHaveBeenCalled();

    // Al ejecutar, cuando el Paso 2 consulta overdueCharges, ya debe ver el cargo creado en Paso 1
    lateFeeRepo.findOverdueCharges.mockImplementation(async () =>
      createdChargesInMemory
        .filter((c) => c.type === TypeMembershipCharge.RECURRING_FEE)
        .map((c) => ({
          id: c.id,
          dueDate: c.dueDate,
          description: c.description,
          amount: c.amount,
          pendingAmount: c.pendingAmount,
          status: c.status,
          membershipCharges: [
            {
              playerMembershipId: membership.id,
              playerMembership: membership,
            },
          ],
        })) as any,
    );

    const execution = await service.executeMassRegularization(evalDate);
    expect(execution.mode).toBe('EXECUTION');
    expect(execution.completed).toBe(true);
    expect(execution.membershipRegularization.chargesGenerated).toBe(1);
    expect(execution.lateFeeRegularization.evaluatedCharges).toBe(1);
    expect(execution.lateFeeRegularization.lateFeesRegularized).toBe(1);
    expect(execution.lateFeeRegularization.createdCount).toBe(1);
    // 14 días vencidos (1 al 15) - 5 días gracia = 9 días * 10 = 90
    expect(execution.lateFeeRegularization.totalAmount).toBe(90);
  });

  it('2. Membresía con cargo ya generado: omite generación sin duplicar', async () => {
    const evalDate = new Date('2026-01-10T23:59:59.999Z');
    const membership = buildMembership();
    createdChargesInMemory.push({
      id: 'existing-jan',
      dueDate: new Date('2026-01-01T00:00:00.000Z'),
      amount: 100,
      pendingAmount: 100,
      status: StatusCharge.PENDING,
      description: 'Cuota Enero',
      membershipId: 'mem-1',
      type: TypeMembershipCharge.RECURRING_FEE,
      billingYear: 2026,
      billingMonth: 1,
      billingCycle: null,
    });
    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      membership,
    ]);

    const execution = await service.executeMassRegularization(evalDate);
    expect(execution.membershipRegularization.pendingChargesDetected).toBe(0);
    expect(execution.membershipRegularization.chargesGenerated).toBe(0);
    expect(execution.membershipRegularization.skippedCount).toBe(1);
    expect(prismaMock.charge.create).not.toHaveBeenCalled();
  });

  it('3. Ejecución repetida sin duplicados (idempotencia garantizada)', async () => {
    const evalDate = new Date('2026-01-15T23:59:59.999Z');
    const membership = buildMembership();
    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      membership,
    ]);

    lateFeeRepo.findOverdueCharges.mockImplementation(async () =>
      createdChargesInMemory
        .filter((c) => c.type === TypeMembershipCharge.RECURRING_FEE)
        .map((c) => ({
          id: c.id,
          dueDate: c.dueDate,
          description: c.description,
          amount: c.amount,
          pendingAmount: c.pendingAmount,
          status: c.status,
          membershipCharges: [
            {
              playerMembershipId: membership.id,
              playerMembership: membership,
            },
          ],
        })) as any,
    );

    lateFeeRepo.findExistingLateFeeCharge.mockImplementation(
      async (_tx, parentId) =>
        (createdChargesInMemory.find(
          (c) =>
            c.parentChargeId === parentId &&
            c.type === TypeMembershipCharge.LATE_FEE,
        ) as any) || null,
    );

    const firstRun = await service.executeMassRegularization(evalDate);
    expect(firstRun.membershipRegularization.chargesGenerated).toBe(1);
    expect(firstRun.lateFeeRegularization.lateFeesRegularized).toBe(1);

    const secondRun = await service.executeMassRegularization(evalDate);
    expect(secondRun.membershipRegularization.chargesGenerated).toBe(0);
    expect(secondRun.lateFeeRegularization.lateFeesRegularized).toBe(0);
    expect(secondRun.lateFeeRegularization.skippedCount).toBe(1);
    expect(
      createdChargesInMemory.filter(
        (c) => c.type === TypeMembershipCharge.RECURRING_FEE,
      ),
    ).toHaveLength(1);
    expect(
      createdChargesInMemory.filter(
        (c) => c.type === TypeMembershipCharge.LATE_FEE,
      ),
    ).toHaveLength(1);
  });

  it('4. Membresía que todavía no corresponde facturar (ciclo futuro fuera de ventana): no genera cargo', async () => {
    const evalDate = new Date('2026-01-10T23:59:59.999Z');
    const membership = buildMembership({
      startedAt: new Date('2026-02-01T00:00:00.000Z'),
      nextRecurringChargeGenerationDate: new Date('2026-01-27T00:00:00.000Z'),
    });
    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      membership,
    ]);

    const result = await service.executeMassRegularization(evalDate);
    expect(result.membershipRegularization.pendingChargesDetected).toBe(0);
    expect(result.membershipRegularization.chargesGenerated).toBe(0);
    expect(result.membershipRegularization.skippedReasons).toEqual([
      { reason: 'Próximo ciclo aún no exigible', count: 1 },
    ]);
  });

  it('5. Membresía finalizada/retirada sin puntero pendiente y membresía pausada/suspendida respetan reglas existentes', async () => {
    const evalDate = new Date('2026-02-10T23:59:59.999Z');
    const finishedMembership = buildMembership({
      id: 'mem-finished',
      status: PlayerMembershipStatus.FINISHED,
      endedAt: new Date('2026-01-31T00:00:00.000Z'),
      nextRecurringChargeGenerationDate: null,
    });
    const suspendedWithFullPause = buildMembership({
      id: 'mem-suspended',
      status: PlayerMembershipStatus.SUSPENDED,
      startedAt: new Date('2026-01-01T00:00:00.000Z'),
      nextRecurringChargeGenerationDate: new Date('2026-01-27T00:00:00.000Z'),
      pauses: [
        {
          startDate: new Date('2026-01-31T00:00:00.000Z'),
          endDate: new Date('2026-03-02T00:00:00.000Z'),
        },
      ],
    });
    // Enero ya generado para suspendida
    createdChargesInMemory.push({
      id: 'chg-susp-jan',
      dueDate: new Date('2026-01-01T00:00:00.000Z'),
      amount: 100,
      pendingAmount: 0,
      status: StatusCharge.PAID,
      description: 'Cuota Enero',
      membershipId: 'mem-suspended',
      type: TypeMembershipCharge.RECURRING_FEE,
      billingYear: 2026,
      billingMonth: 1,
      billingCycle: null,
    });

    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      finishedMembership,
      suspendedWithFullPause,
    ]);

    const preview = await service.previewMassRegularization(evalDate);
    expect(preview.membershipRegularization.evaluatedMemberships).toBe(2);
    // Finalizada se omite completamente
    expect(preview.membershipRegularization.skippedCount).toBe(1);
    expect(preview.membershipRegularization.skippedReasons).toContainEqual({
      reason: 'Membresía finalizada o retirada sin ciclos pendientes exigibles',
      count: 1,
    });
    // Suspendida con pausa de mes completo respeta el cálculo del motor (monto prorrateado por pausa)
    expect(preview.membershipRegularization.pendingChargesDetected).toBe(1);
    expect(preview.membershipRegularization.items[0].membershipId).toBe(
      'mem-suspended',
    );
    expect(preview.membershipRegularization.items[0].amount).toBe(0);
  });

  it('6. Temporada con fechas modificadas (extensión de endDate con puntero previo en null): detecta y genera ciclos faltantes sin esperar al Cron', async () => {
    const evalDate = new Date('2026-05-10T23:59:59.999Z');
    // Temporada originalmente hasta Marzo (puntero quedó en null), luego extendida hasta Junio
    const membership = buildMembership({
      id: 'mem-extended',
      nextRecurringChargeGenerationDate: null,
      teamSeason: {
        ...buildMembership().teamSeason,
        season: {
          id: 'season-1',
          name: 'Temporada 2026 Extendida',
          status: 'ACTIVE',
          startDate: new Date('2026-01-01T00:00:00.000Z'),
          endDate: new Date('2026-06-30T23:59:59.999Z'),
        },
      },
    });
    // Enero, Febrero y Marzo ya existían
    for (const month of [1, 2, 3]) {
      createdChargesInMemory.push({
        id: `existing-${month}`,
        dueDate: new Date(`2026-0${month}-01T00:00:00.000Z`),
        amount: 100,
        pendingAmount: 0,
        status: StatusCharge.PAID,
        description: `Cuota ${month}`,
        membershipId: 'mem-extended',
        type: TypeMembershipCharge.RECURRING_FEE,
        billingYear: 2026,
        billingMonth: month,
        billingCycle: null,
      });
    }

    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      membership,
    ]);

    const preview = await service.previewMassRegularization(evalDate);
    // Debe detectar Abril y Mayo (exigibles al 10 de mayo), y NO Junio (exigible recién el 27 de mayo)
    expect(preview.membershipRegularization.pendingChargesDetected).toBe(2);
    expect(
      preview.membershipRegularization.items.map((i) => i.billingMonth),
    ).toEqual([4, 5]);

    const exec = await service.executeMassRegularization(evalDate);
    expect(exec.membershipRegularization.chargesGenerated).toBe(2);
    expect(
      createdChargesInMemory
        .filter((c) => c.membershipId === 'mem-extended')
        .map((c) => c.billingMonth),
    ).toEqual([1, 2, 3, 4, 5]);
  });

  it('7. Cargo con pago parcial (PARTIAL): no se duplica y regulariza mora respetando saldo pendiente', async () => {
    const evalDate = new Date('2026-01-15T23:59:59.999Z');
    const membership = buildMembership();
    createdChargesInMemory.push({
      id: 'chg-partial',
      dueDate: new Date('2026-01-01T00:00:00.000Z'),
      amount: 100,
      pendingAmount: 40,
      status: StatusCharge.PARTIAL,
      description: 'Cuota Enero',
      membershipId: 'mem-1',
      type: TypeMembershipCharge.RECURRING_FEE,
      billingYear: 2026,
      billingMonth: 1,
      billingCycle: null,
    });

    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      membership,
    ]);
    lateFeeRepo.findOverdueCharges.mockResolvedValue([
      {
        id: 'chg-partial',
        dueDate: new Date('2026-01-01T00:00:00.000Z'),
        description: 'Cuota Enero',
        amount: 100,
        pendingAmount: 40,
        status: StatusCharge.PARTIAL,
        membershipCharges: [
          { playerMembershipId: 'mem-1', playerMembership: membership },
        ],
      } as any,
    ]);

    const result = await service.executeMassRegularization(evalDate);
    expect(result.membershipRegularization.chargesGenerated).toBe(0);
    expect(result.lateFeeRegularization.lateFeesRegularized).toBe(1);
    expect(result.lateFeeRegularization.createdCount).toBe(1);
  });

  it('8. Cargo completamente pagado (PAID): no se duplica ni genera mora', async () => {
    const evalDate = new Date('2026-01-15T23:59:59.999Z');
    const membership = buildMembership();
    createdChargesInMemory.push({
      id: 'chg-paid',
      dueDate: new Date('2026-01-01T00:00:00.000Z'),
      amount: 100,
      pendingAmount: 0,
      status: StatusCharge.PAID,
      description: 'Cuota Enero',
      membershipId: 'mem-1',
      type: TypeMembershipCharge.RECURRING_FEE,
      billingYear: 2026,
      billingMonth: 1,
      billingCycle: null,
    });

    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      membership,
    ]);
    // findOverdueCharges solo retorna PENDING/PARTIAL -> lista vacía para cargos PAID
    lateFeeRepo.findOverdueCharges.mockResolvedValue([]);

    const result = await service.executeMassRegularization(evalDate);
    expect(result.membershipRegularization.chargesGenerated).toBe(0);
    expect(result.lateFeeRegularization.evaluatedCharges).toBe(0);
    expect(result.lateFeeRegularization.lateFeesRegularized).toBe(0);
  });

  it('9. Mora ya generada: si está al día se omite; si aumentó el atraso se actualiza solo la diferencia', async () => {
    const evalDate = new Date('2026-01-15T23:59:59.999Z'); // 14 días vencidos - 5 gracia = 9 * 10 = 90
    const membership = buildMembership();
    const overdueCharge = {
      id: 'chg-1',
      dueDate: new Date('2026-01-01T12:00:00.000Z'),
      description: 'Cuota Enero',
      amount: 100,
      pendingAmount: 100,
      status: StatusCharge.PENDING,
      membershipCharges: [
        { playerMembershipId: 'mem-1', playerMembership: membership },
      ],
    } as any;
    lateFeeRepo.findOverdueCharges.mockResolvedValue([overdueCharge]);

    // Caso 9a: Mora ya generada con el mismo monto (90) -> se omite
    lateFeeRepo.findExistingLateFeeCharge.mockResolvedValueOnce({
      id: 'lf-existing',
      amount: 90,
      pendingAmount: 90,
      status: StatusCharge.PENDING,
    } as any);

    const sameResult = await service.executeMassRegularization(evalDate);
    expect(sameResult.lateFeeRegularization.lateFeesRegularized).toBe(0);
    expect(sameResult.lateFeeRegularization.skippedReasons).toContainEqual({
      reason: 'Mora ya generada y actualizada',
      count: 1,
    });

    // Caso 9b: Mora existente era 70 -> se actualiza por diferencia (+20)
    lateFeeRepo.findExistingLateFeeCharge.mockResolvedValueOnce({
      id: 'lf-existing',
      amount: 70,
      pendingAmount: 70,
      status: StatusCharge.PENDING,
    } as any);

    const updatedResult = await service.executeMassRegularization(evalDate);
    expect(updatedResult.lateFeeRegularization.lateFeesRegularized).toBe(1);
    expect(updatedResult.lateFeeRegularization.updatedCount).toBe(1);
    expect(updatedResult.lateFeeRegularization.totalAmount).toBe(20);
    expect(lateFeeRepo.updateLateFeeCharge).toHaveBeenCalledWith(
      expect.anything(),
      'lf-existing',
      expect.objectContaining({ amount: 90, pendingAmount: 90 }),
    );
  });

  it('10. Ejecución simultánea con el Cron Job: bloquea ejecución concurrente y tolera colisión P2002/OCC sin duplicados', async () => {
    const evalDate = new Date('2026-01-15T23:59:59.999Z');

    // 10a: Cron de generación ya activo -> devuelve completed: false con advertencia y cero escrituras
    membershipChargesService.isDailyProcessing.mockReturnValueOnce(true);
    const blockedResult = await service.executeMassRegularization(evalDate);
    expect(blockedResult.completed).toBe(false);
    expect(blockedResult.warnings[0]).toContain('Cron Job');
    expect(
      membershipRepo.getMembershipsForMassRegularization,
    ).not.toHaveBeenCalled();

    // 10b: Colisión de base de datos P2002 o OCC_POINTER_CHANGED por worker paralelo
    const membership = buildMembership();
    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      membership,
    ]);
    prismaMock.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    const raceResult = await service.executeMassRegularization(evalDate);
    expect(raceResult.completed).toBe(true);
    expect(raceResult.errors).toHaveLength(0);
    expect(raceResult.warnings).toHaveLength(1);
    expect(raceResult.membershipRegularization.skippedCount).toBe(1);
    expect(raceResult.membershipRegularization.chargesGenerated).toBe(0);
  });

  it('13. Error durante la generación y rollback transaccional: registra error y continúa con las demás membresías sin corromper datos', async () => {
    const evalDate = new Date('2026-01-15T23:59:59.999Z');
    const failingMembership = buildMembership({ id: 'mem-fail' });
    const okMembership = buildMembership({ id: 'mem-ok' });

    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      failingMembership,
      okMembership,
    ]);

    prismaMock.$transaction
      .mockImplementationOnce(async () => {
        throw new Error('DB_CONNECTION_LOST');
      })
      .mockImplementationOnce(async (cb) => cb(prismaMock));

    const result = await service.executeMassRegularization(evalDate);
    expect(result.completed).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('mem-fail');
    expect(result.errors[0]).toContain('DB_CONNECTION_LOST');
    // La segunda membresía sí se procesó correctamente
    expect(result.membershipRegularization.chargesGenerated).toBe(1);
    expect(
      createdChargesInMemory.filter((c) => c.membershipId === 'mem-fail'),
    ).toHaveLength(0);
    expect(
      createdChargesInMemory.filter((c) => c.membershipId === 'mem-ok'),
    ).toHaveLength(1);
  });

  it('14. Fallo total en Etapa 2 tras Etapa 1 exitosa: preserva reporte de Etapa 1, libera bloqueos y la re-ejecución recupera moras sin duplicar cargos', async () => {
    const evalDate = new Date('2026-01-15T23:59:59.999Z');
    const membership = buildMembership();
    membershipRepo.getMembershipsForMassRegularization.mockResolvedValue([
      membership,
    ]);

    // Primera ejecución: Etapa 1 crea el cargo, Etapa 2 falla completamente antes de evaluar cargos
    lateFeeRepo.findOverdueCharges.mockRejectedValueOnce(
      new Error('LATE_FEE_QUERY_TIMEOUT'),
    );

    const partialRun = await service.executeMassRegularization(evalDate);
    expect(partialRun.completed).toBe(false);
    expect(partialRun.membershipRegularization.chargesGenerated).toBe(1);
    expect(partialRun.lateFeeRegularization.lateFeesRegularized).toBe(0);
    expect(partialRun.errors[0]).toContain('LATE_FEE_QUERY_TIMEOUT');
    expect(partialRun.errors[0]).toContain('Paso 2');
    // Los locks deben haberse liberado en finally
    expect(service.isRunning()).toBe(false);
    expect(membershipChargesService.isDailyProcessing()).toBe(false);
    expect(lateFeeService.isDailyProcessing()).toBe(false);

    // Segunda ejecución: Etapa 1 no duplica el cargo y Etapa 2 completa la mora pendiente
    lateFeeRepo.findOverdueCharges.mockImplementation(async () =>
      createdChargesInMemory
        .filter((c) => c.type === TypeMembershipCharge.RECURRING_FEE)
        .map((c) => ({
          id: c.id,
          dueDate: c.dueDate,
          description: c.description,
          amount: c.amount,
          pendingAmount: c.pendingAmount,
          status: c.status,
          membershipCharges: [
            {
              playerMembershipId: membership.id,
              playerMembership: membership,
            },
          ],
        })) as any,
    );

    const recoveryRun = await service.executeMassRegularization(evalDate);
    expect(recoveryRun.completed).toBe(true);
    expect(recoveryRun.membershipRegularization.chargesGenerated).toBe(0);
    expect(recoveryRun.lateFeeRegularization.lateFeesRegularized).toBe(1);
    expect(
      createdChargesInMemory.filter(
        (c) => c.type === TypeMembershipCharge.RECURRING_FEE,
      ),
    ).toHaveLength(1);
    expect(
      createdChargesInMemory.filter(
        (c) => c.type === TypeMembershipCharge.LATE_FEE,
      ),
    ).toHaveLength(1);
  });

  it('15. Exclusión mutua con MembershipLateFeeCron: retiene lock de moras durante Etapa 1 y libera lock de cargos si moras ya estaba ocupado', async () => {
    const evalDate = new Date('2026-01-15T23:59:59.999Z');

    // 15a: Si MembershipLateFeeCron ya tiene el lock, manual no bloquea cargos ni interfiere
    expect(lateFeeService.tryAcquireDailyLock()).toBe(true);
    const blockedByLateFee = await service.executeMassRegularization(evalDate);
    expect(blockedByLateFee.completed).toBe(false);
    expect(blockedByLateFee.warnings[0]).toContain('Cron Job');
    expect(membershipChargesService.isDailyProcessing()).toBe(false);
    lateFeeService.releaseDailyLock();

    // 15b: Mientras Etapa 1 de manual está activa, Cron de moras detecta lock tomado y cede
    const membership = buildMembership();
    let lateFeeCronConcurrentSkip = false;
    membershipRepo.getMembershipsForMassRegularization.mockImplementationOnce(
      async () => {
        const cronAttempt = await lateFeeService.applyDailyLateFeesWithReport(
          evalDate,
        );
        lateFeeCronConcurrentSkip = cronAttempt.concurrentSkip;
        return [membership];
      },
    );

    const manualRun = await service.executeMassRegularization(evalDate);
    expect(lateFeeCronConcurrentSkip).toBe(true);
    expect(manualRun.completed).toBe(true);
    expect(lateFeeService.isDailyProcessing()).toBe(false);
    expect(membershipChargesService.isDailyProcessing()).toBe(false);
  });
});

describe('Autorización de Regularización Integral (REGULARIZE_MEMBERSHIP_CHARGES)', () => {
  let guard: UserRoleGuard;
  let reflector: Reflector;
  let cacheManager: { get: jest.Mock; set: jest.Mock };
  let prisma: { role: { findUnique: jest.Mock } };

  const buildExecutionContext = (handler: any, user: any): ExecutionContext =>
    ({
      getHandler: () => handler,
      getClass: () => MembershipChargesController,
      switchToHttp: () => ({
        getRequest: () => ({ user }),
      }),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    reflector = new Reflector();
    cacheManager = {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined),
    };
    prisma = {
      role: { findUnique: jest.fn() },
    };
    guard = new UserRoleGuard(reflector, prisma as any, cacheManager as any);
  });

  it('11. Usuario autorizado con REGULARIZE_MEMBERSHIP_CHARGES puede acceder a preview, execute y apply-mass', async () => {
    prisma.role.findUnique.mockResolvedValue({
      permissions: [
        {
          permission: {
            name: 'REGULARIZE_MEMBERSHIP_CHARGES',
            module: { name: 'MEMBERSHIP_CHARGES' },
          },
        },
      ],
    });

    const handlers = [
      MembershipChargesController.prototype.previewMassRegularization,
      MembershipChargesController.prototype.executeMassRegularization,
      MembershipChargesController.prototype.applyMassRegularization,
    ];

    for (const handler of handlers) {
      const metadata = reflector.get<string[]>(PERMISSIONS_KEY, handler);
      expect(metadata).toEqual(['REGULARIZE_MEMBERSHIP_CHARGES']);

      const ctx = buildExecutionContext(handler, {
        id: 'user-auth',
        roleId: 'role-admin',
      });
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
    }
  });

  it('12. Usuario sin permiso REGULARIZE_MEMBERSHIP_CHARGES (incluso con CREATE_MEMBERSHIP_CHARGES) recibe ForbiddenException (403)', async () => {
    prisma.role.findUnique.mockResolvedValue({
      permissions: [
        {
          permission: {
            name: 'CREATE_MEMBERSHIP_CHARGES',
            module: { name: 'MEMBERSHIP_CHARGES' },
          },
        },
        {
          permission: {
            name: 'READ_MEMBERSHIP_CHARGES',
            module: { name: 'MEMBERSHIP_CHARGES' },
          },
        },
      ],
    });

    const handlers = [
      MembershipChargesController.prototype.previewMassRegularization,
      MembershipChargesController.prototype.executeMassRegularization,
      MembershipChargesController.prototype.applyMassRegularization,
    ];

    for (const handler of handlers) {
      const ctx = buildExecutionContext(handler, {
        id: 'user-no-perm',
        roleId: 'role-staff',
      });
      await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
    }
  });
});
