/**
 * Shared dark-themed email template for all Axya transactional emails.
 *
 * Design tokens:
 *   Background (outer): #1a1a1a
 *   Background (card):  #222222
 *   Text primary:       #e5e5e5
 *   Text muted:         #999999
 *   Accent / links:     #CECECE
 *   Border:             #333333
 *   Code background:    #2a2a2a
 */

const FONT_STACK =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

const COLORS = {
  outerBg: '#1a1a1a',
  cardBg: '#222222',
  text: '#e5e5e5',
  muted: '#999999',
  accent: '#CECECE',
  border: '#333333',
  codeBg: '#2a2a2a',
} as const;

// ---------------------------------------------------------------------------
// Helper content blocks
// ---------------------------------------------------------------------------

/**
 * Renders a large, letter-spaced OTP code inside a rounded box.
 */
export function otpCodeBlock(code: string): string {
  return `
    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
      <tr>
        <td align="center" style="padding: 28px 0;">
          <table border="0" cellpadding="0" cellspacing="0" role="presentation" style="margin: 0 auto;">
            <tr>
              <td align="center" valign="middle" style="background-color: ${COLORS.codeBg}; border: 1px solid ${COLORS.border}; border-radius: 10px; padding: 24px 48px; text-align: center;">
                <div style="font-family: ${FONT_STACK}; font-size: 40px; font-weight: 700; letter-spacing: 12px; color: #ffffff; line-height: 1; text-align: center; padding-left: 12px;">${code}</div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>`;
}

/**
 * Renders a CTA button.
 */
export function primaryButton(text: string, url: string): string {
  return `
    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
      <tr>
        <td align="center" style="padding: 28px 0;">
          <!--[if mso]>
          <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word"
            href="${url}" style="height:48px;v-text-anchor:middle;width:220px;" arcsize="13%" fillcolor="#ffffff">
            <w:anchorlock/>
            <center style="color:#0d0d0d;font-family:${FONT_STACK};font-size:16px;font-weight:600;">${text}</center>
          </v:roundrect>
          <![endif]-->
          <!--[if !mso]><!-->
          <a href="${url}" target="_blank"
             style="display: inline-block; background-color: #ffffff; color: #0d0d0d; font-family: ${FONT_STACK}; font-size: 16px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 6px; mso-hide: all;">
            ${text}
          </a>
          <!--<![endif]-->
        </td>
      </tr>
    </table>`;
}

/**
 * Renders a styled quote block (e.g. for an invitation message).
 */
export function messageQuote(text: string): string {
  return `
    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
      <tr>
        <td style="padding: 8px 0 16px 0;">
          <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation"
                 style="background-color: ${COLORS.codeBg}; border-left: 3px solid ${COLORS.accent}; border-radius: 4px;">
            <tr>
              <td style="padding: 14px 18px; font-family: ${FONT_STACK}; font-size: 14px; line-height: 22px; color: ${COLORS.muted}; font-style: italic;">
                &ldquo;${text}&rdquo;
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>`;
}

// ---------------------------------------------------------------------------
// Main wrapper
// ---------------------------------------------------------------------------

export interface WrapEmailTemplateOptions {
  /** Hidden preheader text shown in email client list views. */
  preheader?: string;
  /** The main HTML content to place inside the card. */
  content: string;
  /** Copyright year — defaults to the current year. */
  year?: number;
}

/**
 * Wraps arbitrary HTML content in the Axya dark-themed email shell.
 *
 * The returned string is a complete HTML document ready to be sent as the
 * `html` field of a transactional email via Resend (or any other provider).
 */
export function wrapEmailTemplate(options: WrapEmailTemplateOptions): string {
  const { preheader, content, year = new Date().getFullYear() } = options;

  const preheaderBlock = preheader
    ? `<div style="display:none;font-size:1px;color:${COLORS.outerBg};line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">${preheader}${'&zwnj; &nbsp;'.repeat(30)}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="x-apple-disable-message-reformatting">
  <meta name="color-scheme" content="dark">
  <meta name="supported-color-schemes" content="dark">
  <title>Axya</title>
  <!--[if gte mso 9]>
  <xml>
    <o:OfficeDocumentSettings>
      <o:AllowPNG/>
      <o:PixelsPerInch>96</o:PixelsPerInch>
    </o:OfficeDocumentSettings>
  </xml>
  <![endif]-->
</head>
<body style="margin: 0; padding: 0; word-spacing: normal; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%;">
  ${preheaderBlock}

  <!-- Outer wrapper -->
  <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0"
         style="background-color: transparent;">
    <tr>
      <td align="center" style="padding: 40px 16px;">

        <!-- Inner card -->
        <table role="presentation" width="560" border="0" cellpadding="0" cellspacing="0"
               style="max-width: 560px; width: 100%; background-color: ${COLORS.cardBg}; border: 1px solid ${COLORS.border}; border-radius: 12px;">

          <!-- Logo header -->
          <tr>
            <td align="center" style="padding: 32px 40px 24px 40px;">
              <a href="https://axya.org" target="_blank" style="text-decoration: none;">
                <img src="https://axya.org/branding/DarkT.png" width="120" alt="Axya"
                     style="display: block; border: 0; width: 120px; height: auto;" />
              </a>
            </td>
          </tr>

          <!-- Content area -->
          <tr>
            <td style="padding: 0 40px 32px 40px; font-family: ${FONT_STACK}; font-size: 15px; line-height: 24px; color: ${COLORS.text};">
              ${content}
            </td>
          </tr>

          <!-- Divider -->
          <tr>
            <td style="padding: 0 40px;">
              <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
                <tr>
                  <td style="border-top: 1px solid ${COLORS.border}; font-size: 0; line-height: 0;">&nbsp;</td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding: 24px 40px 32px 40px; font-family: ${FONT_STACK}; text-align: center;">
              <p style="margin: 0 0 12px 0; font-size: 13px; line-height: 20px; color: ${COLORS.muted};">
                &copy; ${year} Axya. All rights reserved.
              </p>
              <p style="margin: 0 0 12px 0; font-size: 13px; line-height: 20px;">
                <a href="https://axya.org" target="_blank" style="color: ${COLORS.accent}; text-decoration: none;">Website</a>
                <span style="color: ${COLORS.border};">&nbsp;&middot;&nbsp;</span>
                <a href="https://axya.org/privacy" target="_blank" style="color: ${COLORS.accent}; text-decoration: none;">Privacy</a>
                <span style="color: ${COLORS.border};">&nbsp;&middot;&nbsp;</span>
                <a href="https://axya.org/contact" target="_blank" style="color: ${COLORS.accent}; text-decoration: none;">Contact</a>
              </p>
              <p style="margin: 0; font-size: 11px; line-height: 18px; color: #555555;">
                You&rsquo;re receiving this email because of your Axya account.
              </p>
            </td>
          </tr>

        </table>
        <!-- /Inner card -->

      </td>
    </tr>
  </table>
  <!-- /Outer wrapper -->

</body>
</html>`;
}
