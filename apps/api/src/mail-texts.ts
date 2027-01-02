import { LOCALES, messageIn, termIn, type AlertKind, type Language, type Role } from '@pos/shared';

// Every email to people of a company, in both languages. Those to the people who run the server are
// in jobs/monitoring.ts, in English only, like the runbook.

interface Text {
  subject: string;
  text: string;
}
const write = (language: Language, texts: Record<Language, [subject: string, ...paragraphs: string[]]>): Text => {
  const [subject, ...paragraphs] = texts[language];
  return { subject, text: paragraphs.join('\n\n') };
};

const formatDate = (date: string) =>
  new Intl.DateTimeFormat(LOCALES.id, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(date));

export const signupMail = (language: Language, link: string) =>
  write(language, {
    en: [
      'Create your company on POS',
      `To create your company, open this link within 1 day:\n${link}`,
      'If you did not ask for this, ignore this email. Nothing has been created.',
    ],
    id: [
      'Buat perusahaan Anda di POS',
      `Untuk membuat perusahaan Anda, buka tautan ini dalam 1 hari:\n${link}`,
      'Jika Anda tidak memintanya, abaikan email ini. Belum ada yang dibuat.',
    ],
  });

export const passwordResetMail = (language: Language, link: string) =>
  write(language, {
    en: [
      'Reset your password',
      'Someone asked to reset the password of your POS account.',
      `To choose a new password, open this link within 1 hour:\n${link}`,
      'If this was not you, ignore this email. Your password has not changed.',
    ],
    id: [
      'Atur ulang kata sandi Anda',
      'Seseorang meminta kata sandi akun POS Anda diatur ulang.',
      `Untuk membuat kata sandi baru, buka tautan ini dalam 1 jam:\n${link}`,
      'Jika itu bukan Anda, abaikan email ini. Kata sandi Anda tidak berubah.',
    ],
  });

export const invitationMail = (language: Language, { company, role, link }: { company: string; role: Role; link: string }) =>
  write(language, {
    en: [
      `Join ${company} on POS`,
      `You are invited to join ${company} on POS as ${role}.`,
      `To accept, open this link within 7 days:\n${link}`,
      'If you did not expect this, ignore this email.',
    ],
    id: [
      `Bergabung dengan ${company} di POS`,
      `Anda diundang bergabung dengan ${company} di POS sebagai ${termIn('id', role)}.`,
      `Untuk menerima undangan, buka tautan ini dalam 7 hari:\n${link}`,
      'Jika Anda tidak mengharapkan undangan ini, abaikan email ini.',
    ],
  });

/** `deletable` is the first day a suspended company can be deleted, or null if it is not suspended. */
export const downloadMail = (language: Language, { company, link, deletable }: { company: string; link: string; deletable: string | null }) =>
  write(language, {
    en: [
      `Download the data of ${company}`,
      `Please download all data of ${company} and keep it. The law can require you to keep your books for years.`,
      `Sign in and choose Download all data:\n${link}`,
      ...(deletable
        ? [`The company is suspended. It can be deleted for good, with all its data, from ${deletable}, or earlier once an owner has downloaded the data.`]
        : []),
    ],
    id: [
      `Unduh data ${company}`,
      `Mohon unduh semua data ${company} dan simpan baik-baik. Hukum dapat mewajibkan Anda menyimpan pembukuan selama bertahun-tahun.`,
      `Masuk, lalu pilih Unduh semua data:\n${link}`,
      ...(deletable
        ? [`Perusahaan ini ditangguhkan. Perusahaan beserta semua datanya bisa dihapus selamanya mulai ${formatDate(deletable)}, atau lebih awal setelah seorang pemilik mengunduh datanya.`]
        : []),
    ],
  });

const ALERTS: Record<AlertKind, Record<Language, [subject: string, meaning: string]>> = {
  mismatch: {
    en: [
      'The books do not agree',
      'The nightly check compared the ledger with the documents and found a difference. This is a mistake in the app, not in your work. Nothing was corrected. Tell the people who run the app.',
    ],
    id: [
      'Pembukuan tidak cocok',
      'Pemeriksaan malam mencocokkan buku besar dengan dokumen dan menemukan selisih. Ini kesalahan aplikasi, bukan kesalahan Anda. Tidak ada yang dikoreksi. Beri tahu pengelola aplikasi.',
    ],
  },
  job_failed: {
    en: ['Nightly work did not finish', 'Work that the app does every night did not finish.'],
    id: ['Pekerjaan malam tidak selesai', 'Pekerjaan yang dilakukan aplikasi setiap malam tidak selesai.'],
  },
  reorder: {
    en: [
      'Items are low and could not be ordered',
      'These items are at or below their reorder point, but the app could not draft an order for them.',
    ],
    id: [
      'Barang menipis dan tidak bisa dipesan',
      'Stok barang ini sudah mencapai batas pesan ulang, tetapi aplikasi tidak bisa membuat draf pesanannya.',
    ],
  },
};
export function alertMail(language: Language, { kind, company, messages, link }: { kind: AlertKind; company: string; messages: string[]; link: string }) {
  const list = messages.map((message) => `- ${messageIn(language, message)}`).join('\n');
  const { en, id } = ALERTS[kind];
  return write(language, {
    en: [`${en[0]} at ${company}`, en[1], list, `See ${link}`],
    id: [`${id[0]} di ${company}`, id[1], list, `Lihat ${link}`],
  });
}
