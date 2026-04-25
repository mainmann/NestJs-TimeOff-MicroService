import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller';
import { TimeOffService } from './modules/timeoff/time-off.service';
import { BalanceService } from './modules/balance/balance.service';
import { HcmSyncService } from './modules/hcm-sync/hcm-sync.service';

describe('AppController', () => {
  let appController: AppController;

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        { provide: TimeOffService, useValue: {} },
        { provide: BalanceService, useValue: {} },
        { provide: HcmSyncService, useValue: {} },
      ],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  describe('health', () => {
    it('should return status ok', () => {
      const result = appController.health();
      expect(result.status).toBe('ok');
      expect(result.timestamp).toBeDefined();
    });
  });
});
