import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UpdateModelPreferenceDto } from './dto/update-model-preference.dto';
import {
  TwoFactorTokenDto,
  UpdateUserDto,
  UpdateUserPreferencesDto,
  UpdateUserSecurityDto,
} from './dto/update-user.dto';

const MODEL_ID = /^[A-Za-z0-9._:-]{1,100}$/;

/** Everything here acts on the signed-in person only. Billing is not changed here: the plan and Stripe ids come only from Stripe's webhook. */
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get('me')
  getCurrentUser(@CurrentUser() user: unknown) {
    return user;
  }

  @Patch('me')
  async updateCurrentUser(
    @CurrentUser('id') userId: string,
    @Body() dto: UpdateUserDto,
  ) {
    return this.usersService.update(userId, {
      ...(dto.username !== undefined ? { username: dto.username } : {}),
      ...(dto.full_name !== undefined ? { full_name: dto.full_name } : {}),
      ...(dto.avatar_url !== undefined
        ? { avatar_url: dto.avatar_url || null }
        : {}),
      ...(dto.bio !== undefined ? { bio: dto.bio } : {}),
    });
  }

  @Delete('me')
  async deleteCurrentUser(@CurrentUser('id') userId: string) {
    await this.usersService.deleteUser(userId);
    return { message: 'Account deleted successfully' };
  }

  @Get('me/model-preferences')
  async getModelPreferences(@CurrentUser('id') userId: string) {
    return this.usersService.getModelPreferences(userId);
  }

  @Patch('me/model-preferences/:modelId')
  async updateModelPreference(
    @CurrentUser('id') userId: string,
    @Param('modelId') modelId: string,
    @Body() dto: UpdateModelPreferenceDto,
  ) {
    if (!MODEL_ID.test(modelId)) {
      throw new BadRequestException('That is not a model id.');
    }
    return this.usersService.updateModelPreference(userId, modelId, {
      ...(dto.is_enabled !== undefined ? { is_enabled: dto.is_enabled } : {}),
      ...(dto.display_order !== undefined
        ? { display_order: dto.display_order }
        : {}),
    });
  }

  @Get('me/model-preferences/initialize')
  async initializeModelPreferences(@CurrentUser('id') userId: string) {
    return this.usersService.initializeDefaultModels(userId);
  }

  @Get('me/preferences')
  async getUserPreferences(@CurrentUser('id') userId: string) {
    return this.usersService.getUserPreferences(userId);
  }

  @Patch('me/preferences')
  async updateUserPreferences(
    @CurrentUser('id') userId: string,
    @Body() dto: UpdateUserPreferencesDto,
  ) {
    return this.usersService.updateUserPreferences(userId, dto);
  }

  @Get('me/security')
  async getUserSecurity(@CurrentUser('id') userId: string) {
    const security = await this.usersService.getUserSecurity(userId);
    // Never send the two-factor secret or the hashed backup codes.
    return {
      id: security.id,
      user_id: security.user_id,
      two_factor_enabled: security.two_factor_enabled,
      last_password_change: security.last_password_change,
      password_reset_required: security.password_reset_required,
      backup_codes_remaining: security.backup_codes.length,
      created_at: security.created_at,
      updated_at: security.updated_at,
    };
  }

  @Patch('me/security')
  async updateUserSecurity(
    @CurrentUser('id') userId: string,
    @Body() dto: UpdateUserSecurityDto,
  ) {
    return this.usersService.updateUserSecurity(userId, {
      password_reset_required: dto.password_reset_required,
    });
  }

  @Post('me/2fa/setup')
  async setup2FA(@CurrentUser() user: { id: string; email: string }) {
    return this.usersService.setup2FA(user.id, user.email);
  }

  @Post('me/2fa/verify')
  async verify2FA(
    @CurrentUser('id') userId: string,
    @Body() dto: TwoFactorTokenDto,
  ) {
    return this.usersService.verify2FASetup(userId, dto.token);
  }

  @Post('me/2fa/disable')
  async disable2FA(
    @CurrentUser('id') userId: string,
    @Body() dto: TwoFactorTokenDto,
  ) {
    return this.usersService.disable2FA(userId, dto.token);
  }

  @Post('me/2fa/backup-codes/regenerate')
  async regenerateBackupCodes(
    @CurrentUser('id') userId: string,
    @Body() dto: TwoFactorTokenDto,
  ) {
    return this.usersService.regenerateBackupCodes(userId, dto.token);
  }

  @Get('me/sessions')
  async getUserSessions(
    @CurrentUser('id') userId: string,
    @CurrentUser('session_id') sessionId: string | null,
  ) {
    return this.usersService.getUserSessions(userId, sessionId);
  }

  @Delete('me/sessions/:sessionId')
  async deleteUserSession(
    @CurrentUser('id') userId: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ) {
    await this.usersService.deleteUserSession(userId, sessionId);
    return { message: 'Session deleted successfully' };
  }

  /** Ends every session but the one asking: each other device is signed out at its next request. */
  @Delete('me/sessions')
  async deleteOtherUserSessions(
    @CurrentUser('id') userId: string,
    @CurrentUser('session_id') sessionId: string | null,
  ) {
    await this.usersService.deleteAllUserSessions(
      userId,
      sessionId ?? undefined,
    );
    return { message: 'Every other session was ended.' };
  }

  @Get('me/billing')
  async getUserBilling(@CurrentUser('id') userId: string) {
    return this.usersService.getUserBilling(userId);
  }
}
