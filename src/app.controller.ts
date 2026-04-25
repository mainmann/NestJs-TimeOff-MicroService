import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { TimeOffService, CreateTimeOffRequestDto, ApproveRequestDto, RejectRequestDto } from './modules/timeoff/time-off.service';
import { BalanceService } from './modules/balance/balance.service';
import { HcmSyncService, WebhookPayload } from './modules/hcm-sync/hcm-sync.service';
import { TimeOffStatus } from './entities/time-off-request.entity';

@Controller('api/v1')
export class AppController {
  constructor(
    private readonly timeOffService: TimeOffService,
    private readonly balanceService: BalanceService,
    private readonly hcmSyncService: HcmSyncService,
  ) {}

  // ─── Balance Endpoints ───────────────────────────────────────────────────────

  @Get('balances/:employeeId/:locationId/:leaveType')
  async getBalance(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
    @Param('leaveType') leaveType: string,
    @Query('refresh') refresh?: string,
  ) {
    return this.balanceService.getBalance(
      employeeId,
      locationId,
      leaveType,
      refresh === 'true',
    );
  }

  // ─── Time-Off Request Endpoints ───────────────────────────────────────────────

  @Post('time-off-requests')
  @HttpCode(HttpStatus.CREATED)
  async createRequest(@Body() dto: CreateTimeOffRequestDto) {
    return this.timeOffService.createRequest(dto);
  }

  @Get('time-off-requests')
  async listRequests(
    @Query('employeeId') employeeId: string,
    @Query('status') status?: TimeOffStatus,
  ) {
    return this.timeOffService.listRequests(employeeId, status);
  }

  @Get('time-off-requests/:id')
  async getRequest(@Param('id') id: string) {
    return this.timeOffService.getRequest(id);
  }

  @Put('time-off-requests/:id/approve')
  async approveRequest(@Param('id') id: string, @Body() dto: ApproveRequestDto) {
    return this.timeOffService.approveRequest(id, dto);
  }

  @Put('time-off-requests/:id/reject')
  async rejectRequest(@Param('id') id: string, @Body() dto: RejectRequestDto) {
    return this.timeOffService.rejectRequest(id, dto);
  }

  @Delete('time-off-requests/:id')
  async cancelRequest(
    @Param('id') id: string,
    @Query('employeeId') employeeId: string,
  ) {
    return this.timeOffService.cancelRequest(id, employeeId);
  }

  @Post('time-off-requests/:id/retry-hcm')
  async retryHcm(@Param('id') id: string) {
    return this.timeOffService.retryHcmSubmission(id);
  }

  // ─── HCM Sync Endpoints ───────────────────────────────────────────────────────

  @Post('sync/batch')
  async triggerBatchSync(@Body() body: { employeeIds?: string[] }) {
    return this.hcmSyncService.runBatchSync(body?.employeeIds);
  }

  @Post('sync/webhook')
  @HttpCode(HttpStatus.OK)
  async handleWebhook(@Body() payload: WebhookPayload) {
    return this.hcmSyncService.processWebhook(payload);
  }

  @Post('sync/retry-failed')
  async retryFailed(@Body() body: { maxRetries?: number }) {
    return this.hcmSyncService.retryFailedSubmissions(body?.maxRetries);
  }

  @Get('health')
  health() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }
}
