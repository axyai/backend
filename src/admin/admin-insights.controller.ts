import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminBillingService } from './admin-billing.service';
import { AdminGuard } from './admin.guard';
import { AdminOperationsService } from './admin-operations.service';

const int = (value: unknown, fallback: number, min: number, max: number) => {
  const n = Number(value);
  return Number.isFinite(n) && value !== undefined && value !== ''
    ? Math.min(Math.max(Math.floor(n), min), max)
    : fallback;
};

/**
 * The operators' Billing and Operations pages: reads only, under the same guard (administrators, and from a browser only the admin host or localhost outside production) and the same rule as the rest of the panel (accounts, counts, sizes, dates, and titles, never what people wrote). Nothing here changes anything, so nothing here needs a fresh confirmation or writes to the audit log.
 */
@Controller('admin')
@UseGuards(AdminGuard)
export class AdminInsightsController {
  constructor(
    private readonly billing: AdminBillingService,
    private readonly operations: AdminOperationsService,
  ) {}

  @Get('billing')
  billingSummary() {
    return this.billing.summary();
  }

  @Get('billing/invoices')
  invoices(
    @Query('q') q?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.billing.invoices({
      q: q?.slice(0, 120),
      status,
      page: int(page, 1, 1, 100_000),
      limit: int(limit, 25, 1, 200),
    });
  }

  @Get('operations')
  operationsSummary() {
    return this.operations.summary();
  }
}
