import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { TimeOffRequest, TimeOffStatus } from '../../entities/time-off-request.entity';
import { SyncAuditLog, SyncEventType } from '../../entities/sync-audit-log.entity';
import { BalanceService } from '../balance/balance.service';
import {
  HcmClientService,
  HcmInsufficientBalanceError,
  HcmInvalidDimensionError,
  HcmError,
} from '../hcm-sync/hcm-client.service';

import { IsString, IsNotEmpty, IsNumber, IsOptional, Min, Validate } from 'class-validator';
import { Type } from 'class-transformer';

export class CreateTimeOffRequestDto {
  @IsString()
  @IsNotEmpty()
  employeeId: string;

  @IsString()
  @IsNotEmpty()
  locationId: string;

  @IsString()
  @IsNotEmpty()
  leaveType: string;

  @IsString()
  @IsNotEmpty()
  startDate: string;

  @IsString()
  @IsNotEmpty()
  endDate: string;

  @IsNumber()
  @Min(0.5)
  days: number;

  @IsString()
  @IsOptional()
  notes?: string;
}

export interface ApproveRequestDto {
  managerId: string;
}

export interface RejectRequestDto {
  managerId: string;
  reason: string;
}

@Injectable()
export class TimeOffService {
  private readonly logger = new Logger(TimeOffService.name);

  constructor(
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    @InjectRepository(SyncAuditLog)
    private readonly auditRepo: Repository<SyncAuditLog>,
    private readonly balanceService: BalanceService,
    private readonly hcmClient: HcmClientService,
    private readonly dataSource: DataSource,
  ) {}

  async createRequest(dto: CreateTimeOffRequestDto): Promise<TimeOffRequest> {
    // Validate dates
    if (new Date(dto.startDate) > new Date(dto.endDate)) {
      throw new BadRequestException('startDate cannot be after endDate');
    }

    // Validate days are positive
    if (dto.days <= 0) {
      throw new BadRequestException('Days must be positive');
    }

    // Check balance availability (will refresh from HCM if stale)
    const balance = await this.balanceService.getBalance(
      dto.employeeId,
      dto.locationId,
      dto.leaveType,
    );

    if (balance.effectiveBalance < dto.days) {
      throw new BadRequestException(
        `Insufficient balance: ${balance.effectiveBalance} days available, ${dto.days} requested`,
      );
    }

    const request = this.requestRepo.create({
      ...dto,
      status: TimeOffStatus.PENDING,
      hcmRetryCount: 0,
    });

    return this.requestRepo.save(request);
  }

  async approveRequest(requestId: string, dto: ApproveRequestDto): Promise<TimeOffRequest> {
    const request = await this.findRequestOrThrow(requestId);

    if (request.status !== TimeOffStatus.PENDING) {
      throw new ConflictException(`Request is in status ${request.status}, cannot approve`);
    }

    // Reserve the balance optimistically
    await this.balanceService.reserveBalance({
      employeeId: request.employeeId,
      locationId: request.locationId,
      leaveType: request.leaveType,
      days: request.days,
      requestId,
    });

    request.status = TimeOffStatus.APPROVED;
    request.managerId = dto.managerId;
    request.approvedAt = new Date();
    await this.requestRepo.save(request);

    // Attempt immediate HCM submission
    await this.submitToHcm(request);

    return this.requestRepo.findOne({ where: { id: requestId } });
  }

  async rejectRequest(requestId: string, dto: RejectRequestDto): Promise<TimeOffRequest> {
    const request = await this.findRequestOrThrow(requestId);

    if (!['PENDING', 'APPROVED'].includes(request.status)) {
      throw new ConflictException(`Request is in status ${request.status}, cannot reject`);
    }

    // Release any reserved balance
    if (request.status === TimeOffStatus.APPROVED) {
      await this.balanceService.releaseBalance({
        employeeId: request.employeeId,
        locationId: request.locationId,
        leaveType: request.leaveType,
        days: request.days,
        requestId,
      });
    }

    request.status = TimeOffStatus.REJECTED;
    request.managerId = dto.managerId;
    request.rejectionReason = dto.reason;
    return this.requestRepo.save(request);
  }

  async cancelRequest(requestId: string, employeeId: string): Promise<TimeOffRequest> {
    const request = await this.findRequestOrThrow(requestId);

    if (request.employeeId !== employeeId) {
      throw new BadRequestException('Cannot cancel another employee\'s request');
    }

    if (!['PENDING', 'APPROVED', 'HCM_FAILED', 'HCM_SUBMITTED'].includes(request.status)) {
      throw new ConflictException(`Request in status ${request.status} cannot be cancelled`);
    }

    const wasApprovedOrFailed = ['APPROVED', 'HCM_FAILED'].includes(request.status);

    if (wasApprovedOrFailed && !request.hcmReferenceId) {
      // Balance was reserved but not yet committed to HCM
      await this.balanceService.releaseBalance({
        employeeId: request.employeeId,
        locationId: request.locationId,
        leaveType: request.leaveType,
        days: request.days,
        requestId,
      });
    } else if (request.hcmReferenceId) {
      // Already committed to HCM - need to reverse
      try {
        await this.hcmClient.reverseDeduction(request.hcmReferenceId, requestId);
        // Refresh balance from HCM after reversal
        await this.balanceService.getBalance(
          request.employeeId,
          request.locationId,
          request.leaveType,
          true,
        );
      } catch (err) {
        this.logger.error(`Failed to reverse HCM deduction: ${err.message}`);
        // Log but continue with cancellation - flag for manual review
        await this.auditRepo.save({
          eventType: SyncEventType.DEDUCTION_SUBMIT,
          employeeId: request.employeeId,
          locationId: request.locationId,
          leaveType: request.leaveType,
          requestId,
          success: false,
          errorMessage: `HCM reversal failed: ${err.message}`,
          metadata: JSON.stringify({ hcmReferenceId: request.hcmReferenceId }),
        });
      }
    }

    request.status = TimeOffStatus.CANCELLED;
    return this.requestRepo.save(request);
  }

  async getRequest(requestId: string): Promise<TimeOffRequest> {
    return this.findRequestOrThrow(requestId);
  }

  async listRequests(
    employeeId: string,
    status?: TimeOffStatus,
  ): Promise<TimeOffRequest[]> {
    const where: any = { employeeId };
    if (status) where.status = status;
    return this.requestRepo.find({ where, order: { createdAt: 'DESC' } });
  }

  /**
   * Retry HCM submission for failed requests.
   * Called by scheduler or manually.
   */
  async retryHcmSubmission(requestId: string): Promise<TimeOffRequest> {
    const request = await this.findRequestOrThrow(requestId);

    if (request.status !== TimeOffStatus.HCM_FAILED) {
      throw new ConflictException(`Request is not in HCM_FAILED status`);
    }

    await this.submitToHcm(request);
    return this.requestRepo.findOne({ where: { id: requestId } });
  }

  private async submitToHcm(request: TimeOffRequest): Promise<void> {
    try {
      const response = await this.hcmClient.submitDeduction({
        employeeId: request.employeeId,
        locationId: request.locationId,
        leaveType: request.leaveType,
        days: request.days,
        requestId: request.id,
        startDate: request.startDate,
        endDate: request.endDate,
      });

      request.hcmReferenceId = response.referenceId;
      request.hcmSubmittedAt = new Date();
      request.status = TimeOffStatus.HCM_SUBMITTED;
      request.hcmError = null;
      await this.requestRepo.save(request);

      // Commit the deduction in our local balance
      await this.balanceService.commitDeduction({
        employeeId: request.employeeId,
        locationId: request.locationId,
        leaveType: request.leaveType,
        days: request.days,
        requestId: request.id,
      });

      this.logger.log(`HCM submission successful for request ${request.id}: ref=${response.referenceId}`);
    } catch (err) {
      request.hcmRetryCount = (request.hcmRetryCount || 0) + 1;
      request.hcmError = err.message;

      if (err instanceof HcmInsufficientBalanceError) {
        // HCM says not enough balance even though we thought we had it
        // This is a sync conflict - release reservation and reject
        this.logger.warn(`HCM reports insufficient balance for ${request.id} - releasing reservation`);
        await this.balanceService.releaseBalance({
          employeeId: request.employeeId,
          locationId: request.locationId,
          leaveType: request.leaveType,
          days: request.days,
          requestId: request.id,
        });
        // Force refresh of HCM balance
        await this.balanceService.getBalance(
          request.employeeId,
          request.locationId,
          request.leaveType,
          true,
        );
        request.status = TimeOffStatus.HCM_FAILED;
        request.rejectionReason = 'HCM reported insufficient balance - please resubmit';
      } else if (err instanceof HcmInvalidDimensionError) {
        // Configuration error - release and fail permanently
        await this.balanceService.releaseBalance({
          employeeId: request.employeeId,
          locationId: request.locationId,
          leaveType: request.leaveType,
          days: request.days,
          requestId: request.id,
        });
        request.status = TimeOffStatus.HCM_FAILED;
      } else {
        // Transient error - keep APPROVED status but mark HCM failed
        // Will be retried by scheduler
        request.status = TimeOffStatus.HCM_FAILED;
      }

      await this.requestRepo.save(request);

      await this.auditRepo.save({
        eventType: SyncEventType.DEDUCTION_SUBMIT,
        employeeId: request.employeeId,
        locationId: request.locationId,
        leaveType: request.leaveType,
        requestId: request.id,
        success: false,
        errorMessage: err.message,
        metadata: JSON.stringify({ retryCount: request.hcmRetryCount }),
      });
    }
  }

  private async findRequestOrThrow(requestId: string): Promise<TimeOffRequest> {
    const request = await this.requestRepo.findOne({ where: { id: requestId } });
    if (!request) throw new NotFoundException(`Time-off request ${requestId} not found`);
    return request;
  }
}
