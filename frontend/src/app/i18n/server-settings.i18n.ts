import { ServerSetting } from 'picsur-shared/dist/dto/server-settings.dto';

// A hint only when the name alone does not say enough: a format, a unit, or a
// consequence worth knowing before changing it
export const ServerSettingUI: {
  [key in ServerSetting]: {
    name: string;
    helpText?: string;
  };
} = {
  [ServerSetting.StorageDriver]: { name: 'Store new images in' },
  [ServerSetting.StoragePath]: {
    name: 'Directory',
    helpText: 'Use an absolute path on the server, such as /picsur/images',
  },
  [ServerSetting.S3Endpoint]: {
    name: 'Endpoint',
    helpText: 'Leave empty for Amazon S3',
  },
  [ServerSetting.S3Region]: { name: 'Region' },
  [ServerSetting.S3Bucket]: {
    name: 'Bucket',
    helpText: 'Testing can create the bucket if it’s missing',
  },
  [ServerSetting.S3Prefix]: {
    name: 'Prefix',
    helpText: 'Optional path within the bucket, such as picsur/',
  },
  [ServerSetting.S3ForcePathStyle]: {
    name: 'Path-style addressing',
    helpText: 'Use URLs like https://host/bucket',
  },
  [ServerSetting.S3AccessKeyId]: { name: 'Access key ID' },
  [ServerSetting.S3SecretAccessKey]: { name: 'Secret access key' },

  [ServerSetting.MaxFileSize]: { name: 'Maximum upload size (MB)' },
  [ServerSetting.MaxConcurrentConversions]: {
    name: 'Maximum concurrent conversions',
  },
  [ServerSetting.ConversionRateLimit]: {
    name: 'New conversions per IP per minute',
    helpText: 'Enter 0 for no limit. Cached versions don’t count',
  },
  [ServerSetting.ConversionTimeLimit]: {
    name: 'Conversion time limit',
    helpText: 'Include the unit, such as 15s or 2m',
  },
  [ServerSetting.ConversionMemoryLimit]: {
    name: 'Memory per conversion (MB)',
    helpText: 'Additional memory a worker can use for each conversion on Linux',
  },
  [ServerSetting.AllowEditing]: {
    name: 'Allow image edits in URLs',
    helpText:
      'Allow resizing, rotation, and other edits. Format conversion is always available',
  },
  [ServerSetting.RemoveDerivativesAfter]: {
    name: 'Remove unused conversions after',
    helpText: 'Enter a duration such as 7d, or 0 to disable cleanup by age',
  },
  [ServerSetting.GuestUploadExpiry]: {
    name: 'Guest uploads expire after',
    helpText:
      'Maximum lifetime for guest uploads. Enter a duration such as 1d, or 0 for no limit',
  },
  [ServerSetting.TrustProxy]: {
    name: 'Trusted proxies',
    helpText:
      'Separate IP addresses or ranges with commas. Use true to trust all proxies or false to trust none',
  },
  [ServerSetting.HostOverride]: {
    name: 'Public address',
    helpText:
      'Full URL for shared links, including any base path, such as https://example.com/picsur',
  },

  [ServerSetting.OidcIssuer]: {
    name: 'Issuer URL',
    helpText:
      'Enter the issuer or discovery URL, such as https://auth.example.com',
  },
  [ServerSetting.OidcClientId]: { name: 'Client ID' },
  [ServerSetting.OidcClientSecret]: { name: 'Client secret' },
  [ServerSetting.OidcScope]: {
    name: 'Scopes',
    helpText: 'Include openid and separate scopes with spaces',
  },
  [ServerSetting.OidcName]: {
    name: 'Provider name',
    helpText: 'Shown on the login button',
  },
  [ServerSetting.OidcUsernameClaim]: {
    name: 'Username claim',
    helpText: 'First claim to try when naming a new account',
  },
  [ServerSetting.OidcAutoRegister]: {
    name: 'Create accounts for new users',
    helpText:
      'Anyone the provider authorizes can create an account, even when guest registration is off',
  },
  [ServerSetting.OidcAutoLaunch]: {
    name: 'Redirect to provider automatically',
  },
  [ServerSetting.PasswordLogin]: {
    name: 'Password login',
    helpText:
      'Link your provider account before turning this off. Turning it off also disables password registration',
  },
  [ServerSetting.JwtExpiry]: {
    name: 'Login token lifetime',
    helpText: 'Include the unit, such as 12h or 7d',
  },
  [ServerSetting.BCryptStrength]: {
    name: 'Password hashing cost',
    helpText: 'Each step from 4 to 15 roughly doubles the work',
  },

  [ServerSetting.TrackingUrl]: { name: 'Ackee server URL' },
  [ServerSetting.TrackingId]: { name: 'Ackee website ID' },

  [ServerSetting.Verbose]: {
    name: 'Verbose logging',
    helpText: 'Can include sensitive data',
  },
};

// What can only be set with environment variables
export const EnvironmentOptionUI: Record<string, string> = {
  PICSUR_HOST: 'Listen address',
  PICSUR_PORT: 'Port',
  PICSUR_BASE_PATH: 'Base path',
  PICSUR_DB_HOST: 'Database server',
  PICSUR_DB_PORT: 'Database port',
  PICSUR_DB_DATABASE: 'Database',
  PICSUR_DB_USERNAME: 'Database user',
  PICSUR_DB_PASSWORD: 'Database password',
  PICSUR_JWT_SECRET: 'Login signing secret',
  PICSUR_ENCRYPTION_KEY: 'Encryption key',
  PICSUR_STATIC_FRONTEND_ROOT: 'Frontend files',
  PICSUR_PRODUCTION: 'Production mode',
  PICSUR_DEMO: 'Demo mode',
  PICSUR_DEMO_INTERVAL: 'Image deletion interval (ms)',
};
