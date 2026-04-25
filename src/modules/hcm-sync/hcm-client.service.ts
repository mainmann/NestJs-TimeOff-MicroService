import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
import axios, { AxiosInstance, AxiosError } from 'axios';
import { ConfigService } from '@nestjs/config';

export interface HcmBalanceRecord {
  employeeId: string;
  locationId: string;
  leaveType: string;
  balance: number;
  lastModified: string;
}

export interface HcmDeductionRequest {
  employeeId: string;
  locationId: string;
  leaveType: string;
  days: number;
  requestId: string;
  startDate: string;
  endDate: string;
}

export interface HcmDeductionResponse {
  success: boolean;
  referenceId: string;
  remainingBalance: number;
  message?: string;
}

export interface HcmBatchPayload {
  balances: HcmBalanceRecord[];
  batchId: string;
  timestamp: string;
}

export class HcmError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly hcmCode?: string,
    public readonly details?: any,
  ) {
    super(message);
    this.name = 'HcmError';
  }
}

export class HcmInsufficientBalanceError extends HcmError {
  constructor(available: number, requested: number) {
    super(
      `Insufficient balance: requested ${requested}, available ${available}`,
      422,
      'INSUFFICIENT_BALANCE',
      { available, requested },
    );
  }
}

export class HcmInvalidDimensionError extends HcmError {
  constructor(details: string) {
    super(`Invalid dimension combination: ${details}`, 400, 'INVALID_DIMENSION', { details });
  }
}

@Injectable()
export class HcmClientService {
  private readonly logger = new Logger(HcmClientService.name);
  private readonly client: AxiosInstance;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(private readonly config: ConfigService) {
    this.baseUrl = this.config.get<string>('HCM_BASE_URL', 'http://localhost:3001');
    this.timeoutMs = this.config.get<number>('HCM_TIMEOUT_MS', 5000);
    this.maxRetries = this.config.get<number>('HCM_MAX_RETRIES', 3);

    this.client = axios.create({
      baseURL: this.baseUrl,
      timeout: this.timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': this.config.get<string>('HCM_API_KEY', 'test-key'),
      },
    });
  }

  /**
   * Real-time balance fetch for a single employee/location/leaveType combination.
   */
  async getBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
  ): Promise<HcmBalanceRecord> {
    return this.withRetry(async () => {
      const res = await this.client.get<HcmBalanceRecord>(
        `/api/balances/${employeeId}/${locationId}/${leaveType}`,
      );
      this.logger.debug(`HCM balance fetched: ${JSON.stringify(res.data)}`);
      return res.data;
    }, 'getBalance');
  }

  /**
   * Submit a time-off deduction to HCM.
   * HCM is the source of truth; we trust its response but also handle edge cases.
   */
  async submitDeduction(request: HcmDeductionRequest): Promise<HcmDeductionResponse> {
    return this.withRetry(
      async () => {
        const res = await this.client.post<HcmDeductionResponse>(
          '/api/deductions',
          request,
        );
        return res.data;
      },
      'submitDeduction',
      false, // do not retry on 4xx errors (idempotency risk)
    );
  }

  /**
   * Reverse a previously submitted deduction (e.g., cancellation).
   */
  async reverseDeduction(hcmReferenceId: string, requestId: string): Promise<void> {
    await this.withRetry(async () => {
      await this.client.delete(`/api/deductions/${hcmReferenceId}`, {
        data: { requestId },
      });
    }, 'reverseDeduction');
  }

  /**
   * Receive a batch push of all balances from HCM.
   * This is triggered by HCM (webhook) or pulled periodically.
   */
  async fetchBatchBalances(employeeIds?: string[]): Promise<HcmBalanceRecord[]> {
    return this.withRetry(async () => {
      const res = await this.client.post<{ balances: HcmBalanceRecord[] }>(
        '/api/balances/batch',
        { employeeIds },
      );
      return res.data.balances;
    }, 'fetchBatchBalances');
  }

  private async withRetry<T>(
    fn: () => Promise<T>,
    operation: string,
    retryOn4xx = false,
    attempt = 1,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (axios.isAxiosError(err)) {
        const axErr = err as AxiosError<any>;
        const status = axErr.response?.status;
        const body = axErr.response?.data;

        // Map known HCM errors to typed errors
        if (status === 422 && body?.code === 'INSUFFICIENT_BALANCE') {
          throw new HcmInsufficientBalanceError(body.available, body.requested);
        }
        if (status === 400 && body?.code === 'INVALID_DIMENSION') {
          throw new HcmInvalidDimensionError(body.details || 'unknown');
        }

        // Retry on 5xx or network errors
        const shouldRetry =
          attempt < this.maxRetries &&
          (retryOn4xx || !status || status >= 500);

        if (shouldRetry) {
          const delay = Math.pow(2, attempt) * 100;
          this.logger.warn(
            `HCM ${operation} failed (attempt ${attempt}), retrying in ${delay}ms`,
          );
          await new Promise((r) => setTimeout(r, delay));
          return this.withRetry(fn, operation, retryOn4xx, attempt + 1);
        }

        this.logger.error(`HCM ${operation} failed after ${attempt} attempts: ${err.message}`);
        throw new HcmError(
          axErr.message,
          status || 503,
          body?.code,
          body,
        );
      }
      throw err;
    }
  }
}
