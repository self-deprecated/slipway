export const MEDIA_RE = /^[0-9a-f]{16}\.(jpg|png|gif|webp|mp4|mov)$/;
export const isVideo = (file: string) => /\.(mp4|mov)$/.test(file);
