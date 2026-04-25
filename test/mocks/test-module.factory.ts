import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { LeaveBalance } from '../../src/entities/leave-balance.entity';
import { TimeOffRequest } from '../../src/entities/time-off-request.entity';
import { SyncAuditLog } from '../../src/entities/sync-audit-log.entity';
import { BalanceService } from '../../src/modules/balance/balance.service';
import { TimeOffService } from '../../src/modules/timeoff/time-off.service';
import { HcmSyncService } from '../../src/modules/hcm-sync/hcm-sync.service';
import { HcmClientService } from '../../src/modules/hcm-sync/hcm-client.service';
import { AppController } from '../../src/app.controller';

export async function createTestingModule(
  hcmClientOverride?: Partial<HcmClientService>,
): Promise<{ module: TestingModule; dataSource: DataSource }> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true }),
      TypeOrmModule.forRoot({
        type: 'sqljs',
        synchronize: true,
        dropSchema: true,
        entities: [LeaveBalance, TimeOffRequest, SyncAuditLog],
        location: ':memory:',
        autoSave: false,
      }),
      TypeOrmModule.forFeature([LeaveBalance, TimeOffRequest, SyncAuditLog]),
    ],
    controllers: [AppController],
    providers: [
      {
        provide: HcmClientService,
        useValue: createMockHcmClient(hcmClientOverride),
      },
      BalanceService,
      TimeOffService,
      HcmSyncService,
    ],
  }).compile();

  const dataSource = moduleRef.get<DataSource>(DataSource);
  return { module: moduleRef, dataSource };
}

export function createMockHcmClient(overrides?: Partial<HcmClientService>): HcmClientService {
  return {
    getBalance: jest.fn().mockResolvedValue({
      employeeId: 'emp1',
      locationId: 'loc1',
      leaveType: 'ANNUAL',
      balance: 10,
      lastModified: new Date().toISOString(),
    }),
    submitDeduction: jest.fn().mockResolvedValue({
      success: true,
      referenceId: 'hcm-ref-001',
      remainingBalance: 8,
    }),
    reverseDeduction: jest.fn().mockResolvedValue(undefined),
    fetchBatchBalances: jest.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as HcmClientService;
}
