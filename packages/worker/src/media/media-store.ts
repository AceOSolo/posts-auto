/**
 * Stockage des images (photos, visuels rendus). En production et en développement : un dossier
 * (en production, le volume Docker « media » du serveur, copié chaque nuit par la sauvegarde) ;
 * en test : la mémoire.
 */
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

export interface MediaStore {
  read(storageKey: string): Promise<Uint8Array>;
  write(storageKey: string, bytes: Uint8Array): Promise<void>;
  /** Supprime le fichier ; sans effet s'il n'existe pas. */
  remove(storageKey: string): Promise<void>;
  /** Taille en octets, sans lire le fichier (vidéo servie par morceaux). */
  size?(storageKey: string): Promise<number>;
  /** Lecture en flux d'un intervalle d'octets, bornes comprises : la vidéo n'est jamais chargée entière. */
  stream?(storageKey: string, range: { readonly start: number; readonly end: number }): ReadableStream<Uint8Array>;
}

/** Le fichier n'existe plus : à distinguer d'une panne du stockage, qu'un nouvel essai résout. */
export class MediaNotFoundError extends Error {
  override readonly name = 'MediaNotFoundError';
  constructor(storageKey: string, options?: ErrorOptions) {
    super(`Média introuvable : ${storageKey}`, options);
  }
}

/** Clé de stockage : segments séparés par « / », sans « .. », sans chemin absolu. */
const KEY_PATTERN = /^(?!.*\.\.)[\w-]+(?:\/[\w.-]+)*$/;

export function assertStorageKey(storageKey: string): void {
  if (!KEY_PATTERN.test(storageKey)) throw new Error(`Clé de stockage invalide : « ${storageKey} »`);
}

export class MemoryMediaStore implements MediaStore {
  readonly #files = new Map<string, Uint8Array>();

  async read(storageKey: string): Promise<Uint8Array> {
    assertStorageKey(storageKey);
    const bytes = this.#files.get(storageKey);
    if (bytes === undefined) throw new MediaNotFoundError(storageKey);
    return bytes;
  }

  async write(storageKey: string, bytes: Uint8Array): Promise<void> {
    assertStorageKey(storageKey);
    this.#files.set(storageKey, bytes);
  }

  async remove(storageKey: string): Promise<void> {
    assertStorageKey(storageKey);
    this.#files.delete(storageKey);
  }
}

export class FileMediaStore implements MediaStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = path.resolve(root);
  }

  #pathOf(storageKey: string): string {
    assertStorageKey(storageKey);
    const resolved = path.resolve(this.#root, storageKey);
    if (!resolved.startsWith(this.#root + path.sep)) throw new Error(`Clé de stockage hors du dossier : « ${storageKey} »`);
    return resolved;
  }

  async read(storageKey: string): Promise<Uint8Array> {
    try {
      return await readFile(this.#pathOf(storageKey));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new MediaNotFoundError(storageKey, { cause: error });
      throw error;
    }
  }

  async write(storageKey: string, bytes: Uint8Array): Promise<void> {
    const target = this.#pathOf(storageKey);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }

  async remove(storageKey: string): Promise<void> {
    await rm(this.#pathOf(storageKey), { force: true });
  }

  async size(storageKey: string): Promise<number> {
    try {
      return (await stat(this.#pathOf(storageKey))).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new MediaNotFoundError(storageKey, { cause: error });
      throw error;
    }
  }

  stream(storageKey: string, range: { readonly start: number; readonly end: number }): ReadableStream<Uint8Array> {
    return Readable.toWeb(createReadStream(this.#pathOf(storageKey), { start: range.start, end: range.end })) as unknown as ReadableStream<Uint8Array>;
  }
}
