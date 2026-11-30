import { Module } from '@nestjs/common';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { AuthModule } from '../auth/auth.module';
import { ConnectionsModule } from '../connections/connections.module';

@Module({
  imports: [AuthModule, ConnectionsModule],
  controllers: [UsersController],
  providers: [UsersService],
})
export class UsersModule {}
