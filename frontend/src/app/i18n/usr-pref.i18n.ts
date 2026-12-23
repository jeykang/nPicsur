import { UsrPreference } from 'picsur-shared/dist/dto/usr-preferences.enum';

export const UsrPreferenceFriendlyNames: {
  [key in UsrPreference]: string;
} = {
  [UsrPreference.KeepOriginal]: 'Keep original file',
  [UsrPreference.DefaultExpiry]: 'New images expire after',
};

export const UsrPreferenceHelpText: {
  [key in UsrPreference]: string;
} = {
  [UsrPreference.KeepOriginal]:
    'Save a separate copy of each new upload. Anyone who can view the image can download the original, including any location data it contains.',
  [UsrPreference.DefaultExpiry]:
    'Applies to future uploads unless you choose a different expiry in ShareX or the API.',
};
