/**
 * Mock HCM Server
 * Simulates a real HCM (e.g., Workday/SAP) with:
 * - Balance storage per employee/location/leaveType
 * - Real balance validation
 * - Work anniversary bonus simulation
 * - Configurable failure modes for testing
 */
import express from 'express';
import { Server } from 'http';

export interface MockHcmBalance {
  employeeId: string;
  locationId: string;
  leaveType: string;
  balance: number;
  lastModified: string;
}

export interface MockHcmConfig {
  port?: number;
  failureRate?: number;        // 0-1, probability of 5xx error
  latencyMs?: number;          // simulated latency
  returnBalanceErrors?: boolean; // whether to return INSUFFICIENT_BALANCE errors
}

export class MockHcmServer {
  private app: express.Application;
  private server: Server | null = null;
  private balances: Map<string, MockHcmBalance> = new Map();
  private deductions: Map<string, any> = new Map();
  private config: MockHcmConfig;
  private requestLog: any[] = [];

  constructor(config: MockHcmConfig = {}) {
    this.config = {
      port: config.port || 3001,
      failureRate: config.failureRate || 0,
      latencyMs: config.latencyMs || 0,
      returnBalanceErrors: config.returnBalanceErrors !== false,
    };
    this.app = express();
    this.app.use(express.json());
    this.setupRoutes();
  }

  private key(employeeId: string, locationId: string, leaveType: string): string {
    return `${employeeId}:${locationId}:${leaveType}`;
  }

  seedBalance(balance: MockHcmBalance): void {
    this.balances.set(
      this.key(balance.employeeId, balance.locationId, balance.leaveType),
      { ...balance, lastModified: balance.lastModified || new Date().toISOString() },
    );
  }

  getBalance(employeeId: string, locationId: string, leaveType: string): MockHcmBalance | null {
    return this.balances.get(this.key(employeeId, locationId, leaveType)) || null;
  }

  setBalance(employeeId: string, locationId: string, leaveType: string, balance: number): void {
    const k = this.key(employeeId, locationId, leaveType);
    const existing = this.balances.get(k);
    this.balances.set(k, {
      employeeId, locationId, leaveType, balance,
      lastModified: new Date().toISOString(),
    });
  }

  /** Simulate a work anniversary bonus */
  applyAnniversaryBonus(employeeId: string, locationId: string, leaveType: string, bonus: number): void {
    const k = this.key(employeeId, locationId, leaveType);
    const existing = this.balances.get(k);
    if (existing) {
      this.balances.set(k, {
        ...existing,
        balance: existing.balance + bonus,
        lastModified: new Date().toISOString(),
      });
    }
  }

  getRequestLog(): any[] {
    return [...this.requestLog];
  }

  clearRequestLog(): void {
    this.requestLog = [];
  }

  private setupRoutes(): void {
    // Middleware: simulate latency and failures
    this.app.use(async (req, res, next) => {
      this.requestLog.push({ method: req.method, path: req.path, body: req.body, timestamp: new Date() });

      if (this.config.latencyMs) {
        await new Promise((r) => setTimeout(r, this.config.latencyMs));
      }

      if (this.config.failureRate > 0 && Math.random() < this.config.failureRate) {
        return res.status(503).json({ error: 'HCM temporarily unavailable', code: 'SERVICE_UNAVAILABLE' });
      }

      next();
    });

    // GET single balance
    this.app.get('/api/balances/:employeeId/:locationId/:leaveType', (req, res) => {
      const { employeeId, locationId, leaveType } = req.params;
      const record = this.balances.get(this.key(employeeId, locationId, leaveType));

      if (!record) {
        return res.status(404).json({ error: 'Balance not found', code: 'NOT_FOUND' });
      }

      res.json(record);
    });

    // POST batch balances
    this.app.post('/api/balances/batch', (req, res) => {
      const { employeeIds } = req.body || {};
      let records = Array.from(this.balances.values());

      if (employeeIds && Array.isArray(employeeIds)) {
        records = records.filter((r) => employeeIds.includes(r.employeeId));
      }

      res.json({ balances: records, batchId: `hcm-batch-${Date.now()}`, timestamp: new Date().toISOString() });
    });

    // POST deduction
    this.app.post('/api/deductions', (req, res) => {
      const { employeeId, locationId, leaveType, days, requestId } = req.body;

      // Validate dimensions
      if (!employeeId || !locationId || !leaveType) {
        return res.status(400).json({
          error: 'Invalid dimension combination',
          code: 'INVALID_DIMENSION',
          details: 'Missing required fields',
        });
      }

      const k = this.key(employeeId, locationId, leaveType);
      const record = this.balances.get(k);

      if (!record) {
        return res.status(400).json({
          error: 'Invalid dimension combination',
          code: 'INVALID_DIMENSION',
          details: `No balance record for ${employeeId}/${locationId}/${leaveType}`,
        });
      }

      // Idempotency: if we've already processed this request
      if (this.deductions.has(requestId)) {
        const existing = this.deductions.get(requestId);
        return res.json(existing);
      }

      if (this.config.returnBalanceErrors && record.balance < days) {
        return res.status(422).json({
          error: 'Insufficient balance',
          code: 'INSUFFICIENT_BALANCE',
          available: record.balance,
          requested: days,
        });
      }

      // Apply deduction
      record.balance = Math.max(0, record.balance - days);
      record.lastModified = new Date().toISOString();
      this.balances.set(k, record);

      const referenceId = `hcm-ref-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const response = {
        success: true,
        referenceId,
        remainingBalance: record.balance,
        message: 'Deduction applied successfully',
      };

      this.deductions.set(requestId, response);
      res.json(response);
    });

    // DELETE deduction (reversal)
    this.app.delete('/api/deductions/:referenceId', (req, res) => {
      const { referenceId } = req.params;
      const { requestId } = req.body || {};

      // Find the deduction
      const entry = Array.from(this.deductions.entries()).find(
        ([, v]) => v.referenceId === referenceId,
      );

      if (!entry) {
        return res.status(404).json({ error: 'Deduction not found', code: 'NOT_FOUND' });
      }

      this.deductions.delete(entry[0]);

      // Re-credit the employee (simplified - in reality we'd track this)
      // Find original request info from log
      const originalReq = this.requestLog.find(
        (r) => r.body?.requestId === entry[0] && r.method === 'POST',
      );

      if (originalReq) {
        const { employeeId, locationId, leaveType, days } = originalReq.body;
        const k = this.key(employeeId, locationId, leaveType);
        const record = this.balances.get(k);
        if (record) {
          record.balance += days;
          record.lastModified = new Date().toISOString();
          this.balances.set(k, record);
        }
      }

      res.json({ success: true, message: 'Deduction reversed' });
    });
  }

  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = this.app.listen(this.config.port, () => {
        const addr = this.server.address() as any;
        resolve(addr.port);
      });
      this.server.on('error', reject);
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.server) return resolve();
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  reset(): void {
    this.balances.clear();
    this.deductions.clear();
    this.requestLog = [];
  }
}
