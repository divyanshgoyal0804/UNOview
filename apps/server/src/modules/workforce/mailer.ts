import { createTransport } from 'nodemailer';

export interface Mail {
  to: string[];
  subject: string;
  text: string;
  attachments?: { filename: string; content: string }[];
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** SMTP delivery. Only constructed when SMTP_URL is configured; there is no e-mail otherwise. */
export class SmtpMailer implements Mailer {
  private readonly transport: ReturnType<typeof createTransport>;
  constructor(
    url: string,
    private readonly from: string,
  ) {
    this.transport = createTransport(url);
  }

  async send(mail: Mail): Promise<void> {
    await this.transport.sendMail({ from: this.from, to: mail.to, subject: mail.subject, text: mail.text, ...(mail.attachments && { attachments: mail.attachments }) });
  }
}
