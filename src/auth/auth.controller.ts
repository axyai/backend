import { Controller, Post, Body, Req, UseGuards, Get } from '@nestjs/common';
import { AuthService } from './auth.service';
import { OtpService } from './otp.service';
import { RegisterDto, VerifyRegistrationDto } from './dto/register.dto';
import {
  LoginDto,
  VerifyLoginDto,
  VerifyTwoFactorDto,
  CheckUsernameDto,
} from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { Request } from 'express';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { CurrentUser } from './decorators/current-user.decorator';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../common/decorators/public.decorator';

/** Routes that send a code by email: five a minute from one connection, and OtpService adds the longer limits (twenty an hour from one connection; five an hour and ten a day to one address). */
const SENDS_MAIL = { default: { ttl: 60_000, limit: 5 } };
/** Routes that check a code or a token: ten a minute from one address, so a six-digit code cannot be guessed by trying them all. */
const CHECKS_CODE = { default: { ttl: 60_000, limit: 10 } };

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly otp: OtpService,
  ) {}

  @Public()
  @Throttle(CHECKS_CODE)
  @Post('check-username')
  async checkUsername(@Body() checkUsernameDto: CheckUsernameDto) {
    return this.authService.checkUsername(checkUsernameDto);
  }

  @Public()
  @Throttle(SENDS_MAIL)
  @Post('initiate-registration')
  async initiateRegistration(
    @Body() registerDto: RegisterDto,
    @Req() req: Request,
  ) {
    await this.otp.takeSender(req.ip);
    return this.authService.initiateRegistration(registerDto);
  }

  @Public()
  @Throttle(CHECKS_CODE)
  @Post('verify-registration')
  async verifyRegistration(
    @Body() verifyRegistrationDto: VerifyRegistrationDto,
    @Req() req: Request,
  ) {
    return this.authService.verifyRegistration(verifyRegistrationDto, req);
  }

  @Public()
  @Throttle(SENDS_MAIL)
  @Post('initiate-login')
  async initiateLogin(@Body() loginDto: LoginDto, @Req() req: Request) {
    await this.otp.takeSender(req.ip);
    return this.authService.initiateLogin(loginDto);
  }

  @Public()
  @Throttle(CHECKS_CODE)
  @Post('verify-login')
  async verifyLogin(
    @Body() verifyLoginDto: VerifyLoginDto,
    @Req() req: Request,
  ) {
    return this.authService.verifyLogin(verifyLoginDto, req);
  }

  /** The second step of a sign-in for an account with two-factor on. */
  @Public()
  @Throttle(CHECKS_CODE)
  @Post('verify-two-factor')
  async verifyTwoFactor(@Body() dto: VerifyTwoFactorDto, @Req() req: Request) {
    return this.authService.verifyTwoFactor(dto, req);
  }

  @Public()
  @Throttle(CHECKS_CODE)
  @Post('refresh')
  async refresh(@Body() refreshTokenDto: RefreshTokenDto, @Req() req: Request) {
    return this.authService.refreshToken(refreshTokenDto.refresh_token, req);
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard)
  async logout(
    @CurrentUser('id') userId: string,
    @CurrentUser('session_id') sessionId: string | null,
    @Body() refreshTokenDto: RefreshTokenDto,
  ) {
    await this.authService.logout(
      userId,
      refreshTokenDto.refresh_token,
      sessionId,
    );
    return { message: 'Logged out successfully' };
  }

  @Get('profile')
  @UseGuards(JwtAuthGuard)
  async getProfile(@CurrentUser() user: any) {
    return { user };
  }
}
