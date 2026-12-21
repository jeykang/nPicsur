export interface ShareXObject {
  Version: string;
  Name: string;
  DestinationType: string;
  RequestMethod: string;
  RequestURL: string;
  Headers: {
    Authorization: string;
  };
  Body: string;
  FileFormName: string;
  URL: string;
  ThumbnailURL: string;
  DeletionURL?: string;
  ErrorMessage: string;
}

// Expires after is in seconds, 0 for never, or null for the user's default
export function BuildShareX(
  host: string,
  apikey: string,
  preferredExt: string,
  canDelete: boolean,
  expiresAfter: number | null = null,
): ShareXObject {
  const query = expiresAfter === null ? '' : `?expires_after=${expiresAfter}`;
  const base: ShareXObject = {
    Version: '14.1.0',
    Name: 'Picsur',
    DestinationType: 'ImageUploader',
    RequestMethod: 'POST',
    RequestURL: `${host}/api/image/upload${query}`,
    Headers: {
      Authorization: `Api-Key ${apikey}`,
    },
    Body: 'MultipartFormData',
    FileFormName: 'image',
    URL: `${host}/i/{json:data.short_id}${preferredExt}`,
    ThumbnailURL: `${host}/i/{json:data.short_id}.jpg?width=128&shrinkonly=yes`,
    ErrorMessage: '{json:data.message}',
  };

  if (canDelete) {
    // The confirmation endpoint still takes a UUID and the deletion key.
    base.DeletionURL = `${host}/api/image/delete/{json:data.id}/{json:data.delete_key}`;
  }

  return base;
}
