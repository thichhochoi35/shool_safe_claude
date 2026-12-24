import { restore } from '../src/server/outbound.ts';
const [file, target] = process.argv.slice(2);
if (!file || !target || !process.env.BACKUP_KEY) throw new Error('Dùng: BACKUP_KEY=... npx tsx scripts/restore-backup.ts <tệp.enc> <đích state.json>');
restore(file, process.env.BACKUP_KEY, target);
console.log('Đã khôi phục vào', target);
