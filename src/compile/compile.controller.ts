import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CompileService, CompileResult } from './compile.service';
import { CompileDto } from './dto/compile.dto';

/** Compiles a LaTeX document for a signed-in person (a TikZ figure in a reply, a document in a panel). Limited to 20 compiles a minute from one address, under the compiler's own budget for Axya. */
@Controller('compile')
export class CompileController {
  constructor(private readonly compileService: CompileService) {}

  @Post()
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  compile(@Body() body: CompileDto): Promise<CompileResult> {
    return this.compileService.compile(body);
  }
}
