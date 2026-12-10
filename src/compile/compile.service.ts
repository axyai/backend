import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { siteUrls } from '../common/site';
import type { CompileDto } from './dto/compile.dto';

/** What the compiler answers: whether it produced a PDF, the PDF as base64, the TeX log, the error lines found in it, and how long it took in milliseconds. */
export interface CompileResult {
  success: boolean;
  pdf: string | null;
  log: string;
  errors: string[];
  duration: number;
}

/** The whole document may not exceed this many characters across its files. The compiler has its own limits; this one refuses an oversized request before it leaves the server. */
const MAX_TOTAL_CHARACTERS = 8_000_000;
const TIMEOUT_MS = 120_000;

/**
 * Compiles LaTeX by calling TeXeR's compiler instead of running TeX here. Axya identifies itself with its own client key (TEXER_COMPILER_KEY, sent as X-Compiler-Key), which TeXeR's compiler lists under the name "axya" in its COMPILER_CLIENT_KEYS; that gives Axya its own budget of compiles a minute and lets the key be revoked without touching anyone else. Without a key the compiler treats the call as anonymous, which is allowed outside production only.
 */
@Injectable()
export class CompileService {
  private readonly logger = new Logger(CompileService.name);

  constructor(private readonly config: ConfigService) {}

  async compile(input: CompileDto): Promise<CompileResult> {
    const mainFile = input.mainFile ?? input.files[0].path;
    if (!input.files.some((file) => file.path === mainFile)) {
      throw new BadRequestException(
        `The main file "${mainFile}" is not among the files sent.`,
      );
    }
    const total = input.files.reduce(
      (sum, file) => sum + file.content.length,
      0,
    );
    if (total > MAX_TOTAL_CHARACTERS) {
      throw new PayloadTooLargeException(
        'The document is too large to compile (the limit is 8 MB across all files).',
      );
    }

    const key = this.config.get<string>('TEXER_COMPILER_KEY');
    if (!key && this.config.get<string>('NODE_ENV') === 'production') {
      throw new ServiceUnavailableException(
        'LaTeX compilation is not set up on this server.',
      );
    }

    let response: Response;
    try {
      response = await fetch(`${siteUrls().compiler}/compile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(key ? { 'X-Compiler-Key': key } : {}),
        },
        body: JSON.stringify({
          files: input.files,
          mainFile,
          engine: input.engine ?? 'pdflatex',
          compileMode: 'normal',
          stopOnFirstError: false,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.warn(
        `The compiler could not be reached: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
      throw new ServiceUnavailableException(
        'The LaTeX compiler could not be reached. Try again in a moment.',
      );
    }

    if (response.status === 429) {
      throw new HttpException(
        'Too many compiles at once. Wait a few seconds and try again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (response.status === 503) {
      throw new ServiceUnavailableException(
        'The LaTeX compiler is busy. Try again in a moment.',
      );
    }

    let body: Partial<CompileResult> | null;
    try {
      body = (await response.json()) as Partial<CompileResult>;
    } catch {
      body = null;
    }
    if (!body || typeof body.success !== 'boolean') {
      this.logger.warn(
        `The compiler answered ${response.status} with a body that is not a compile result.`,
      );
      throw new BadGatewayException(
        'The LaTeX compiler gave an answer that could not be read. Try again in a moment.',
      );
    }

    // A document that fails to compile is an ordinary result, not an error of this route: the caller shows the log and the error lines.
    return {
      success: body.success,
      pdf: typeof body.pdf === 'string' ? body.pdf : null,
      log: typeof body.log === 'string' ? body.log : '',
      errors: Array.isArray(body.errors)
        ? body.errors.filter((line): line is string => typeof line === 'string')
        : [],
      duration: typeof body.duration === 'number' ? body.duration : 0,
    };
  }
}
