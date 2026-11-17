import { Injectable, NotFoundException } from '@nestjs/common';
import { CreateFileDto } from './dto/create-file.dto';
import { UpdateFileDto } from './dto/update-file.dto';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class FilesService {
  constructor(private prisma: PrismaService) {}

  async verifyUserAccess(userId: string, fileId: string): Promise<void> {
    const file = await this.prisma.file.findUnique({
      where: { id: fileId },
    });

    // Only the uploader can see a file, and to anyone else it does not exist.
    if (!file || file.uploaded_by !== userId) {
      throw new NotFoundException(
        'That file does not exist, or you do not have access to it.',
      );
    }
  }

  create(createFileDto: CreateFileDto) {
    return 'This action adds a new file';
  }

  findAllByUser(userId: string) {
    return `This action returns all files for user ${userId}`;
  }

  findAll() {
    return `This action returns all files`;
  }

  findOne(id: string) {
    return `This action returns a #${id} file`;
  }

  update(id: string, updateFileDto: UpdateFileDto) {
    return `This action updates a #${id} file`;
  }

  remove(id: string) {
    return `This action removes a #${id} file`;
  }
}
