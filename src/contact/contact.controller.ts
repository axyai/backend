import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../common/decorators/public.decorator';
import { ContactService } from './contact.service';
import { ContactDto } from './dto/contact.dto';

/** The site's contact form. Open to anyone, so it is limited to three messages a minute from one address. */
@Controller('contact')
export class ContactController {
  constructor(private readonly contact: ContactService) {}

  @Public()
  @Post()
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 3 } })
  send(@Body() body: ContactDto): Promise<{ sent: true }> {
    return this.contact.send(body);
  }
}
