/**
 * Ce qui manque pour vendre : npm run verifier-vente -w @posts-auto/worker. Lecture seule, sans
 * appel externe. Tout se renseigne dans le back-office, page « Offre et éditeur ».
 * Code de sortie 1 tant que la vente ne peut pas ouvrir.
 */
import { DEFAULT_DATABASE_URL, createDatabase } from '@posts-auto/db';
import { saleReadiness } from '@posts-auto/services';

const db = createDatabase(process.env['DATABASE_URL'] ?? DEFAULT_DATABASE_URL, { maxConnections: 1 });

try {
  const readiness = await saleReadiness(db);
  console.log(readiness.ready ? 'Vente ouverte.' : 'Vente pas encore ouverte.');
  console.log(`Formules achetables : ${readiness.sellablePlans.length > 0 ? readiness.sellablePlans.join(', ') : 'aucune'}`);
  if (readiness.missing.length > 0) {
    console.log(`\nÀ renseigner dans le back-office (${readiness.missing.length}) :`);
    for (const item of readiness.missing) console.log(`  - ${item}`);
  }
  if (readiness.legalReviewPending) console.log('\nTextes légaux : relecture par un juriste à faire, puis date à renseigner. Les pages restent marquées « Projet » jusque-là.');
  process.exitCode = readiness.ready ? 0 : 1;
} finally {
  await db.destroy();
}
