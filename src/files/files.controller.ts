import {
  Controller,
  Delete,
  Get,
  NotImplementedException,
  Patch,
  Post,
} from '@nestjs/common';

const NOT_YET =
  'Files are not available yet. To share a paper, add a PDF to a chat instead.';

/** The general file library is not built yet. Every route answers 501 rather than pretending to work, and none reads a body, so nothing can be written through it. */
@Controller('files')
export class FilesController {
  @Post()
  create(): never {
    throw new NotImplementedException(NOT_YET);
  }

  @Get()
  findAll(): never {
    throw new NotImplementedException(NOT_YET);
  }

  @Get(':id')
  findOne(): never {
    throw new NotImplementedException(NOT_YET);
  }

  @Patch(':id')
  update(): never {
    throw new NotImplementedException(NOT_YET);
  }

  @Delete(':id')
  remove(): never {
    throw new NotImplementedException(NOT_YET);
  }
}
