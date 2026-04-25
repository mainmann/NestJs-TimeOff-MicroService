import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { ConfigModule, ConfigService } from '@nestjs/config';
import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { HcmClientService, HcmInsufficientBalanceError, HcmInvalidDimensionError, HcmError } from '../../src/modules/hcm-sync/hcm-client.service';

// We need to mock axios at module level
jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return {
    ...actual,
    create: jest.fn(() => ({
      get: jest.fn(),
      post: jest.fn(),
      delete: jest.fn(),
    })),
    isAxiosError: actual.isAxiosError,
  };
});

describe('HcmClientService', () => {
  let service: HcmClientService;
  let mockAxiosInstance: any;

  beforeEach(async () => {
    mockAxiosInstance = {
      get: jest.fn(),
      post: jest.fn(),
      delete: jest.fn(),
    };
    (axios.create as jest.Mock).mockReturnValue(mockAxiosInstance);

    const module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true })],
      providers: [HcmClientService],
    }).compile();

    service = module.get<HcmClientService>(HcmClientService);
  });

  describe('getBalance', () => {
    it('returns balance on success', async () => {
      const mockBalance = {
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 10, lastModified: new Date().toISOString(),
      };
      mockAxiosInstance.get.mockResolvedValue({ data: mockBalance });

      const result = await service.getBalance('emp1', 'loc1', 'ANNUAL');
      expect(result.balance).toBe(10);
    });

    it('throws HcmInsufficientBalanceError on 422 INSUFFICIENT_BALANCE', async () => {
      const error = {
        isAxiosError: true,
        response: { status: 422, data: { code: 'INSUFFICIENT_BALANCE', available: 2, requested: 5 } },
        message: 'Request failed',
      };
      mockAxiosInstance.get.mockRejectedValue(error);
      (axios.isAxiosError as unknown as jest.Mock) = jest.fn().mockReturnValue(true);

      await expect(service.getBalance('emp1', 'loc1', 'ANNUAL'))
        .rejects.toThrow(HcmInsufficientBalanceError);
    });

    it('throws HcmInvalidDimensionError on 400 INVALID_DIMENSION', async () => {
      const error = {
        isAxiosError: true,
        response: { status: 400, data: { code: 'INVALID_DIMENSION', details: 'Bad combo' } },
        message: 'Request failed',
      };
      mockAxiosInstance.get.mockRejectedValue(error);
      (axios.isAxiosError as unknown as jest.Mock) = jest.fn().mockReturnValue(true);

      await expect(service.getBalance('emp1', 'loc1', 'ANNUAL'))
        .rejects.toThrow(HcmInvalidDimensionError);
    });
  });

  describe('submitDeduction', () => {
    it('returns deduction response on success', async () => {
      mockAxiosInstance.post.mockResolvedValue({
        data: { success: true, referenceId: 'ref-001', remainingBalance: 7 },
      });

      const result = await service.submitDeduction({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        days: 3, requestId: 'req1', startDate: '2025-08-01', endDate: '2025-08-03',
      });

      expect(result.referenceId).toBe('ref-001');
    });

    it('does not retry on 422 (idempotency safety)', async () => {
      const error = {
        isAxiosError: true,
        response: { status: 422, data: { code: 'INSUFFICIENT_BALANCE', available: 0, requested: 3 } },
        message: 'Unprocessable',
      };
      mockAxiosInstance.post.mockRejectedValue(error);
      (axios.isAxiosError as unknown as jest.Mock) = jest.fn().mockReturnValue(true);

      await expect(service.submitDeduction({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        days: 3, requestId: 'req1', startDate: '2025-08-01', endDate: '2025-08-03',
      })).rejects.toThrow(HcmInsufficientBalanceError);

      // Should only be called once, no retries for 4xx
      expect(mockAxiosInstance.post).toHaveBeenCalledTimes(1);
    });
  });
});
