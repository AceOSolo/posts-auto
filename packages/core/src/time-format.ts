/**
 * L'heure s'écrit d'une seule façon dans tout le produit : « 9 h », « 9 h 30 », « 14 h 05 ».
 */

export function hourLabel(hour: number, minute: number): string {
  return minute === 0 ? `${hour} h` : `${hour} h ${String(minute).padStart(2, '0')}`;
}

/** « 09:30 » devient « 9 h 30 ». */
export function timeLabel(time: string): string {
  const match = /^(\d{1,2}):(\d{2})/.exec(time);
  return match === null ? time : hourLabel(Number(match[1]), Number(match[2]));
}

/** Réécrit les heures « 09:05 » d'un texte produit par `Intl`. */
export function frenchHours(text: string): string {
  return text.replace(/(?<![\d:])(\d{1,2}):(\d{2})(?![\d:])/g, (_, hour: string, minute: string) => hourLabel(Number(hour), Number(minute)));
}

/** `Intl.DateTimeFormat` en français, avec l'heure au format commun. */
export function frenchDateTime(options: Intl.DateTimeFormatOptions): { format(date: Date): string } {
  const formatter = new Intl.DateTimeFormat('fr-FR', options);
  return { format: (date) => frenchHours(formatter.format(date)) };
}
