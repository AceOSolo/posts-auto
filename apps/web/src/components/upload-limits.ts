/** Limites d'envoi de photos, vérifiées dans le navigateur avant de perdre une saisie. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** Un envoi complet tient sous la limite du serveur (25 Mo), avec une marge pour le reste du formulaire. */
export const MAX_REQUEST_BYTES = 24 * 1024 * 1024;
/** M4 : une vidéo, 200 Mo au plus (MAX_VIDEO_BYTES côté serveur). */
export const MAX_VIDEO_UPLOAD_BYTES = 200 * 1024 * 1024;

const inMegabytes = (bytes: number) => `${Math.ceil(bytes / (1024 * 1024))} Mo`;

/** Ce qui empêche d'envoyer ces photos, en français ; null si tout va bien. */
export function photosProblem(files: readonly File[], options: { readonly maxFiles: number; readonly checkTotal: boolean }): string | null {
  if (files.length > options.maxFiles) return `Au plus ${options.maxFiles} photos à la fois : vous en avez choisi ${files.length}.`;
  const heavy = files.find((file) => file.size > MAX_PHOTO_BYTES);
  if (heavy !== undefined) return `« ${heavy.name} » pèse ${inMegabytes(heavy.size)} : 10 Mo au plus par photo.`;
  if (options.checkTotal) {
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (total > MAX_REQUEST_BYTES) return `Ces photos pèsent ${inMegabytes(total)} au total : ${inMegabytes(MAX_REQUEST_BYTES)} au plus par demande. Retirez-en une ou choisissez des photos plus légères.`;
  }
  return null;
}
