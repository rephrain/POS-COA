import { createTransport } from 'nodemailer';

export interface Message {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send: (message: Message) => Promise<void>;
}

/** Sends through any SMTP service, such as `smtps://user:password@smtp.example.com`. */
export function smtpMailer(smtpUrl: string, from: string): Mailer {
  const url = new URL(smtpUrl);
  // Fail within seconds instead of the default of minutes, because people wait for the result.
  for (const name of ['connectionTimeout', 'greetingTimeout', 'socketTimeout']) {
    url.searchParams.set(name, '10000');
  }
  const transport = createTransport(url.href);
  return {
    send: async (message) => {
      await transport.sendMail({ from, ...message });
    },
  };
}
