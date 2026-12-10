import { ConnectionsService } from '../connections/connections.service';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { TwoFactorService } from '../auth/two-factor.service';
import { LiveEvents } from '../yjs/live-events.service';
import { StorageCleanupService } from '../trash/storage-cleanup.service';
import { UpdateUserPreferencesDto } from './dto/update-user.dto';
import { NotificationTriggers } from '../notifications/notification-triggers.service';
import { NotificationStream } from '../notifications/notification-stream.service';

/** The profile fields a person may change about themself. */
export interface ProfileUpdate {
  username?: string;
  full_name?: string;
  avatar_url?: string | null;
  bio?: string;
}

interface User {
  id: string;
  email: string;
  username: string;
  full_name: string;
  avatar_url: string | null;
  bio: string | null;
  created_at: Date;
  updated_at: Date;
  last_login_at: Date;
  subscription_tier: string;
  subscription_status: string;
}

export interface PublicUser {
  id: string;
  email: string;
  username: string;
  full_name: string;
  avatar_url: string | null;
  bio: string | null;
  subscription_tier: string;
  subscription_status: string;
  created_at: Date;
  updated_at: Date;
  last_login_at: Date;
}

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private twoFactorService: TwoFactorService,
    /** Ends the live connections of a session that is ended (yjs/live-events.service.ts). */
    @Optional() private readonly live?: LiveEvents,
    /** Removes from the bucket what the account stored, once its rows are gone (trash/storage-cleanup.service.ts). */
    @Optional() private readonly cleanup?: StorageCleanupService,
    /** Security notices (two-factor changes, sessions ended), always on (notifications/). */
    @Optional() private readonly notify?: NotificationTriggers,
    /** Ends the notification streams of a session that is ended. */
    @Optional() private readonly stream?: NotificationStream,
    /** Ends Axya's access at each provider a deleted account connected (connections/connections.service.ts). */
    @Optional() private readonly connections?: ConnectionsService,
  ) {}

  async findAll(): Promise<PublicUser[]> {
    return this.prisma.user.findMany({
      select: {
        id: true,
        email: true,
        username: true,
        full_name: true,
        avatar_url: true,
        bio: true,
        subscription_tier: true,
        subscription_status: true,
        created_at: true,
        updated_at: true,
        last_login_at: true,
      },
    });
  }

  async findOne(id: string): Promise<PublicUser | null> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        username: true,
        full_name: true,
        avatar_url: true,
        bio: true,
        subscription_tier: true,
        subscription_status: true,
        created_at: true,
        updated_at: true,
        last_login_at: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }

  async findByEmail(email: string): Promise<PublicUser | null> {
    return this.prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        username: true,
        full_name: true,
        avatar_url: true,
        bio: true,
        subscription_tier: true,
        subscription_status: true,
        created_at: true,
        updated_at: true,
        last_login_at: true,
      },
    });
  }

  async findByUsername(username: string): Promise<PublicUser | null> {
    return this.prisma.user.findUnique({
      where: { username },
      select: {
        id: true,
        email: true,
        username: true,
        full_name: true,
        avatar_url: true,
        bio: true,
        subscription_tier: true,
        subscription_status: true,
        created_at: true,
        updated_at: true,
        last_login_at: true,
      },
    });
  }

  async findByEmailFull(email: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: { email },
    });
  }

  async findByUsernameFull(username: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: { username },
    });
  }

  async create(userData: Partial<User>): Promise<PublicUser> {
    return this.prisma.user.create({
      data: userData as any,
      select: {
        id: true,
        email: true,
        username: true,
        full_name: true,
        avatar_url: true,
        bio: true,
        subscription_tier: true,
        subscription_status: true,
        created_at: true,
        updated_at: true,
        last_login_at: true,
      },
    });
  }

  async update(
    id: string,
    userData: ProfileUpdate,
  ): Promise<PublicUser | null> {
    try {
      if (userData.username) {
        const existingUserWithUsername = await this.prisma.user.findUnique({
          where: { username: userData.username },
        });
        if (existingUserWithUsername && existingUserWithUsername.id !== id) {
          throw new ConflictException(
            'That username is taken. Choose another one.',
          );
        }
      }

      return await this.prisma.user.update({
        where: { id },
        data: {
          ...(userData.username !== undefined
            ? { username: userData.username }
            : {}),
          ...(userData.full_name !== undefined
            ? { full_name: userData.full_name }
            : {}),
          ...(userData.avatar_url !== undefined
            ? { avatar_url: userData.avatar_url }
            : {}),
          ...(userData.bio !== undefined ? { bio: userData.bio } : {}),
          updated_at: new Date(),
        },
        select: {
          id: true,
          email: true,
          username: true,
          full_name: true,
          avatar_url: true,
          bio: true,
          subscription_tier: true,
          subscription_status: true,
          created_at: true,
          updated_at: true,
          last_login_at: true,
        },
      });
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new NotFoundException('User not found');
    }
  }

  /**
   * Deletes an account for good, with what it alone owns. Refused, in words, in the two cases where deleting would hurt someone: a subscription that would keep charging, and a project in use that other people are members of (their chats and papers live in it). The person's own projects (shared ones in the trash included: their members already lost them) and the chats they own go with the account, in use or in the trash; everything else follows by the database's own cascades (papers they uploaded anywhere, highlights, keys, sessions). Then the stored objects go: every key those rows named and every key under the account's own prefixes in the bucket, except one another remaining row still points at (a picture they put on someone else's whiteboard stays on it).
   */
  async deleteUser(id: string): Promise<void> {
    const person = await this.prisma.user.findUnique({
      where: { id },
      select: { id: true, subscription_status: true, avatar_url: true },
    });
    if (!person) throw new NotFoundException('User not found');

    const billing = await this.prisma.userBilling.findUnique({
      where: { user_id: id },
      select: { stripe_subscription_id: true },
    });
    if (
      billing?.stripe_subscription_id &&
      person.subscription_status !== 'cancelled'
    ) {
      throw new ConflictException(
        'Your subscription is still running and would keep charging. Cancel it under Settings, Billing, then delete your account.',
      );
    }

    // trash: every project the person owns, trashed ones too: all of them go with the account.
    const owned = await this.prisma.project.findMany({
      where: { created_by: id },
      select: {
        id: true,
        title: true,
        deleted_at: true,
        members: {
          where: { user_id: { not: id } },
          select: { id: true },
          take: 1,
        },
      },
    });
    const shared = owned.filter(
      (project) => !project.deleted_at && project.members.length > 0,
    );
    if (shared.length > 0) {
      const names = shared
        .slice(0, 3)
        .map((project) => `"${project.title}"`)
        .join(', ');
      const more = shared.length > 3 ? `, and ${shared.length - 3} more` : '';
      throw new ConflictException(
        `Other people are members of ${shared.length === 1 ? 'a project' : `${shared.length} projects`} you own (${names}${more}). Delete ${shared.length === 1 ? 'it' : 'them'} or remove the other members first, then delete your account.`,
      );
    }

    // trash: every chat the person owns, trashed ones too.
    const chats =
      (await this.prisma.chat.findMany({
        where: { created_by: id },
        select: { id: true },
      })) ?? [];
    // What the rows to be deleted point at in the bucket, read while they exist, and what the account stored under its own prefixes.
    const collected = this.cleanup
      ? await this.cleanup.collect({
          projectIds: owned.map((project) => project.id),
          chatIds: chats.map((chat) => chat.id),
          uploaderId: id,
        })
      : { keys: [], panelIds: [], fileIds: [] };
    const listed = this.cleanup ? await this.cleanup.keysOfAccount(id) : [];
    // The picture's address is whatever the person saved in their profile, so its object goes only when it is under the account's own prefix; a key that names someone else's file is left alone.
    const named = this.cleanup?.keyOf(person.avatar_url) ?? null;
    const avatar =
      named?.split('/')[2] === `usr_${id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
        ? named
        : null;

    // Each provider the person connected is told to end Axya's access while the tokens to tell it with still exist; a provider that cannot be told does not hold up the deletion.
    await this.connections?.revokeAll(id);
    // The person's own projects first: the database refuses to delete someone who still owns one. If a step after it failed, the person would only have to press Delete again.
    await this.prisma.project.deleteMany({ where: { created_by: id } });
    await this.prisma.chat.deleteMany({ where: { created_by: id } });
    await this.prisma.user.delete({ where: { id } });
    for (const chat of chats) this.live?.chatDeleted(chat.id);
    for (const project of owned) this.live?.recheck({ projectId: project.id });
    if (!this.cleanup) return;
    const files = await this.cleanup.dropOrphanFiles(collected.fileIds);
    await this.cleanup.remove(
      [...collected.keys, ...files, ...listed, ...(avatar ? [avatar] : [])],
      'account',
    );
  }

  async remove(id: string): Promise<void> {
    try {
      await this.prisma.user.delete({
        where: { id },
      });
    } catch (error) {
      throw new NotFoundException('User not found');
    }
  }

  // Model Preferences
  async getModelPreferences(userId: string) {
    // Define all available models (this should match frontend config)
    const allModels = [
      {
        model_id: 'gpt-4-turbo',
        model_name: 'GPT-4 Turbo',
        provider: 'OpenAI',
        display_order: 0,
      },
      {
        model_id: 'gpt-4',
        model_name: 'GPT-4',
        provider: 'OpenAI',
        display_order: 1,
      },
      {
        model_id: 'gpt-3.5-turbo',
        model_name: 'GPT-3.5 Turbo',
        provider: 'OpenAI',
        display_order: 2,
      },
      {
        model_id: 'gpt-4o',
        model_name: 'GPT-4o',
        provider: 'OpenAI',
        display_order: 3,
      },
      {
        model_id: 'gpt-4o-mini',
        model_name: 'GPT-4o Mini',
        provider: 'OpenAI',
        display_order: 4,
      },
      {
        model_id: 'claude-3-5-sonnet-20241022',
        model_name: 'Claude 3.5 Sonnet',
        provider: 'Anthropic',
        display_order: 5,
      },
      {
        model_id: 'claude-3-opus-20240229',
        model_name: 'Claude 3 Opus',
        provider: 'Anthropic',
        display_order: 6,
      },
      {
        model_id: 'claude-3-sonnet-20240229',
        model_name: 'Claude 3 Sonnet',
        provider: 'Anthropic',
        display_order: 7,
      },
      {
        model_id: 'claude-3-haiku-20240307',
        model_name: 'Claude 3 Haiku',
        provider: 'Anthropic',
        display_order: 8,
      },
      {
        model_id: 'gemini-pro',
        model_name: 'Gemini Pro',
        provider: 'Google',
        display_order: 9,
      },
      {
        model_id: 'gemini-pro-vision',
        model_name: 'Gemini Pro Vision',
        provider: 'Google',
        display_order: 10,
      },
      {
        model_id: 'llama-3-70b',
        model_name: 'Llama 3 70B',
        provider: 'Meta',
        display_order: 11,
      },
      {
        model_id: 'llama-3-8b',
        model_name: 'Llama 3 8B',
        provider: 'Meta',
        display_order: 12,
      },
      {
        model_id: 'mistral-large',
        model_name: 'Mistral Large',
        provider: 'Mistral',
        display_order: 13,
      },
      {
        model_id: 'mistral-medium',
        model_name: 'Mistral Medium',
        provider: 'Mistral',
        display_order: 14,
      },
      {
        model_id: 'mistral-small',
        model_name: 'Mistral Small',
        provider: 'Mistral',
        display_order: 15,
      },
      {
        model_id: 'command-r-plus',
        model_name: 'Command R+',
        provider: 'Cohere',
        display_order: 16,
      },
      {
        model_id: 'command-r',
        model_name: 'Command R',
        provider: 'Cohere',
        display_order: 17,
      },
    ];

    // Fetch user's preferences
    const userPrefs = await this.prisma.userModelPreference.findMany({
      where: { user_id: userId },
    });

    // Create a map of user preferences
    const userPrefsMap = new Map(
      userPrefs.map((pref) => [pref.model_id, pref.is_enabled]),
    );

    // Merge all models with user preferences (default to enabled if no pref exists)
    return allModels.map((model) => ({
      model_id: model.model_id,
      model_name: model.model_name,
      provider: model.provider,
      is_enabled: userPrefsMap.has(model.model_id)
        ? userPrefsMap.get(model.model_id)
        : true,
      display_order: model.display_order,
    }));
  }

  async updateModelPreference(
    userId: string,
    modelId: string,
    data: { is_enabled?: boolean; display_order?: number },
  ) {
    // Upsert: create if doesn't exist, update if exists
    return this.prisma.userModelPreference.upsert({
      where: {
        user_id_model_id: {
          user_id: userId,
          model_id: modelId,
        },
      },
      update: data,
      create: {
        user_id: userId,
        model_id: modelId,
        model_name: modelId, // Will be updated by the frontend
        provider: 'Unknown', // Will be updated by the frontend
        is_enabled: data.is_enabled ?? true,
        display_order: data.display_order ?? 0,
      },
    });
  }

  async initializeDefaultModels(userId: string) {
    const defaultModels = [
      {
        model_id: 'gpt-4',
        model_name: 'GPT-4',
        provider: 'OpenAI',
        is_enabled: true,
        display_order: 0,
      },
      {
        model_id: 'gpt-4-turbo',
        model_name: 'GPT-4 Turbo',
        provider: 'OpenAI',
        is_enabled: true,
        display_order: 1,
      },
      {
        model_id: 'gpt-3.5-turbo',
        model_name: 'GPT-3.5 Turbo',
        provider: 'OpenAI',
        is_enabled: true,
        display_order: 2,
      },
      {
        model_id: 'claude-3-5-sonnet-20241022',
        model_name: 'Claude 3.5 Sonnet',
        provider: 'Anthropic',
        is_enabled: true,
        display_order: 3,
      },
      {
        model_id: 'claude-3-opus-20240229',
        model_name: 'Claude 3 Opus',
        provider: 'Anthropic',
        is_enabled: false,
        display_order: 4,
      },
      {
        model_id: 'claude-3-sonnet-20240229',
        model_name: 'Claude 3 Sonnet',
        provider: 'Anthropic',
        is_enabled: false,
        display_order: 5,
      },
    ];

    const existingPrefs = await this.prisma.userModelPreference.findMany({
      where: { user_id: userId },
    });

    if (existingPrefs.length === 0) {
      await this.prisma.userModelPreference.createMany({
        data: defaultModels.map((model) => ({
          user_id: userId,
          ...model,
        })),
      });
    }

    return this.getModelPreferences(userId);
  }

  // User Preferences (Appearance)
  async getUserPreferences(userId: string) {
    let prefs = await this.prisma.userPreference.findUnique({
      where: { user_id: userId },
    });

    // Create default preferences if none exist
    if (!prefs) {
      prefs = await this.prisma.userPreference.create({
        data: { user_id: userId },
      });
    }

    return prefs;
  }

  async updateUserPreferences(userId: string, dto: UpdateUserPreferencesDto) {
    const data = {
      theme: dto.theme,
      language: dto.language,
      timezone: dto.timezone,
      notifications_enabled: dto.notifications_enabled,
      email_notifications: dto.email_notifications,
      font_size: dto.font_size,
      compact_mode: dto.compact_mode,
      sidebar_position: dto.sidebar_position,
      animations_enabled: dto.animations_enabled,
      accent_color: dto.accent_color,
    };
    return this.prisma.userPreference.upsert({
      where: { user_id: userId },
      update: data,
      create: { user_id: userId, ...data },
    });
  }

  // User Security
  async getUserSecurity(userId: string) {
    // Use upsert to avoid race condition
    const security = await this.prisma.userSecurity.upsert({
      where: { user_id: userId },
      update: {}, // No update needed, just return existing
      create: { user_id: userId },
    });

    return security;
  }

  async updateUserSecurity(
    userId: string,
    data: { password_reset_required: boolean },
  ) {
    const security = await this.prisma.userSecurity.upsert({
      where: { user_id: userId },
      update: { password_reset_required: data.password_reset_required },
      create: {
        user_id: userId,
        password_reset_required: data.password_reset_required,
      },
    });
    return {
      two_factor_enabled: security.two_factor_enabled,
      password_reset_required: security.password_reset_required,
      updated_at: security.updated_at,
    };
  }

  // Two-Factor Authentication
  async setup2FA(userId: string, email: string) {
    // Starting setup writes a new secret. On an account with two-factor on, that would swap the secret its sign-ins are checked against without a code from the old one: a stolen session could move two-factor to its own app, and a person who pressed the button would be locked out of theirs. It is turned off first, which needs a code.
    const current = await this.prisma.userSecurity.findUnique({
      where: { user_id: userId },
      select: { two_factor_enabled: true },
    });
    if (current?.two_factor_enabled)
      throw new ConflictException(
        'Two-factor sign-in is already on. Turn it off first to set it up again.',
      );

    // Generate secret
    const { secret, otpauth_url } = this.twoFactorService.generateSecret(email);

    if (!otpauth_url) {
      throw new BadRequestException('Failed to generate 2FA secret');
    }

    // Generate QR code
    const qrCode = await this.twoFactorService.generateQRCode(otpauth_url);

    // Stored sealed, and not enabled until a first code proves the app has it.
    const stored = this.twoFactorService.sealForStorage(secret);
    await this.prisma.userSecurity.upsert({
      where: { user_id: userId },
      update: { two_factor_secret: stored },
      create: { user_id: userId, two_factor_secret: stored },
    });

    return {
      secret,
      qrCode,
    };
  }

  async verify2FASetup(userId: string, token: string) {
    const security = await this.getUserSecurity(userId);

    if (!security.two_factor_secret) {
      throw new BadRequestException('2FA setup not initiated');
    }

    // Counted for the account with the sign-in's codes (two-factor.service.ts), so a stolen session cannot guess its way through.
    const secret = security.two_factor_secret;
    const isValid = await this.twoFactorService.tryCode(userId, () =>
      this.twoFactorService.verifyToken(secret, token),
    );

    if (!isValid) {
      throw new BadRequestException('Invalid verification code');
    }

    // Generate backup codes
    const backupCodes = this.twoFactorService.generateBackupCodes(8);
    const hashedCodes = this.twoFactorService.hashBackupCodes(backupCodes);

    // Enable 2FA and store backup codes
    await this.prisma.userSecurity.update({
      where: { user_id: userId },
      data: {
        two_factor_enabled: true,
        backup_codes: hashedCodes,
      },
    });
    void this.notify?.twoFactorChanged({ userId, on: true });

    return {
      enabled: true,
      backupCodes, // Return plain text codes only once
    };
  }

  async disable2FA(userId: string, token: string) {
    const security = await this.getUserSecurity(userId);

    if (!security.two_factor_enabled || !security.two_factor_secret) {
      throw new BadRequestException('2FA is not enabled');
    }

    // Counted for the account with the sign-in's codes (two-factor.service.ts), so a stolen session cannot guess its way through.
    const secret = security.two_factor_secret;
    const isValid = await this.twoFactorService.tryCode(userId, () =>
      this.twoFactorService.verifyToken(secret, token),
    );

    if (!isValid) {
      throw new BadRequestException('Invalid verification code');
    }

    // Disable 2FA and clear secret/backup codes
    await this.prisma.userSecurity.update({
      where: { user_id: userId },
      data: {
        two_factor_enabled: false,
        two_factor_secret: null,
        backup_codes: [],
      },
    });
    void this.notify?.twoFactorChanged({ userId, on: false });

    return { disabled: true };
  }

  async regenerateBackupCodes(userId: string, token: string) {
    const security = await this.getUserSecurity(userId);

    if (!security.two_factor_enabled || !security.two_factor_secret) {
      throw new BadRequestException('2FA is not enabled');
    }

    // Counted for the account with the sign-in's codes (two-factor.service.ts), so a stolen session cannot guess its way through.
    const secret = security.two_factor_secret;
    const isValid = await this.twoFactorService.tryCode(userId, () =>
      this.twoFactorService.verifyToken(secret, token),
    );

    if (!isValid) {
      throw new BadRequestException('Invalid verification code');
    }

    // Generate new backup codes
    const backupCodes = this.twoFactorService.generateBackupCodes(8);
    const hashedCodes = this.twoFactorService.hashBackupCodes(backupCodes);

    // Update backup codes
    await this.prisma.userSecurity.update({
      where: { user_id: userId },
      data: {
        backup_codes: hashedCodes,
      },
    });

    return { backupCodes };
  }

  // User Sessions
  /** Where this person is signed in, most recent first. `is_current` marks the session the request itself came from. */
  async getUserSessions(userId: string, currentSessionId?: string | null) {
    const sessions = await this.prisma.userSession.findMany({
      where: { user_id: userId },
      select: {
        id: true,
        device_name: true,
        browser: true,
        os: true,
        ip_address: true,
        location: true,
        last_active: true,
        created_at: true,
      },
      orderBy: { last_active: 'desc' },
    });
    return sessions.map((session) => ({
      ...session,
      is_current: session.id === currentSessionId,
    }));
  }

  async deleteUserSession(userId: string, sessionId: string) {
    const session = await this.prisma.userSession.findFirst({
      where: { id: sessionId, user_id: userId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    // CRITICAL: Revoke ALL refresh tokens linked to this session.
    // Without this, deleting a session is cosmetic — the attacker's tokens remain valid.
    await this.prisma.refreshToken.updateMany({
      where: {
        user_id: userId,
        session_id: sessionId,
        is_revoked: false,
      },
      data: { is_revoked: true },
    });

    // Only this session's tokens: matching by address as well would sign out every other device on the same network, the caller's own included. Tokens tied to no session are ended by "sign out everywhere else".

    await this.prisma.userSession.delete({
      where: { id: sessionId },
    });
    this.live?.recheck({ sessionId });
    this.stream?.closeFor(userId, 'session_ended', sessionId);
    void this.notify?.sessionsEnded({ userId, count: 1 });
  }

  async deleteAllUserSessions(userId: string, exceptSessionId?: string) {
    // Revoke ALL refresh tokens for this user (except current session's tokens)
    const revokeWhere: Prisma.RefreshTokenWhereInput = {
      user_id: userId,
      is_revoked: false,
    };
    // `not` alone never matches a token tied to no session (SQL's NULL), so those are named too.
    if (exceptSessionId) {
      revokeWhere.OR = [
        { session_id: null },
        { session_id: { not: exceptSessionId } },
      ];
    }
    await this.prisma.refreshToken.updateMany({
      where: revokeWhere,
      data: { is_revoked: true },
    });

    const ending = await this.prisma.userSession.findMany({
      where: {
        user_id: userId,
        ...(exceptSessionId && { id: { not: exceptSessionId } }),
      },
      select: { id: true },
    });
    // Delete all sessions (except current)
    await this.prisma.userSession.deleteMany({
      where: {
        user_id: userId,
        ...(exceptSessionId && { id: { not: exceptSessionId } }),
      },
    });
    this.live?.recheck({ userId });
    for (const session of ending ?? [])
      this.stream?.closeFor(userId, 'session_ended', session.id);
    if (ending?.length)
      void this.notify?.sessionsEnded({ userId, count: ending.length });
  }

  // User Billing
  async getUserBilling(userId: string) {
    let billing = await this.prisma.userBilling.findUnique({
      where: { user_id: userId },
    });

    if (!billing) {
      billing = await this.prisma.userBilling.create({
        data: { user_id: userId },
      });
    }

    return billing;
  }
}
