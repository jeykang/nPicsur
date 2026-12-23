import { AbstractControl, ValidationErrors, Validators } from '@angular/forms';
import {
  MaxPasswordBytes,
  PasswordBytes,
} from 'picsur-shared/dist/validators/user.validators';
import { errorsToError } from './util.validator';

// Match this with user entity in shared lib
// (Security is not handled here, this is only for the user)

export const UsernameValidators = [
  Validators.minLength(4),
  Validators.maxLength(32),
  Validators.pattern('^[a-zA-Z0-9]+$'),
];

export const CreateUsernameError = (
  errors: ValidationErrors | null,
): string => {
  const error = errorsToError(errors);
  switch (error) {
    case 'required':
      return 'Username is required';
    case 'minlength':
      return 'Use at least 4 characters';
    case 'maxlength':
      return 'Use no more than 32 characters';
    case 'pattern':
      return 'Use only A–Z, a–z, and 0–9';
    case 'unavailable':
      return 'That username is taken. Changing capitalization won’t make it available';
    default:
      return 'Invalid username';
  }
};

export const PasswordValidators = [
  Validators.minLength(4),
  Validators.maxLength(1024),
];

// For passwords that are being set, older ones can be longer
export const NewPasswordValidators = [
  Validators.minLength(4),
  (control: AbstractControl): ValidationErrors | null =>
    PasswordBytes(control.value ?? '') > MaxPasswordBytes
      ? { maxbytes: true }
      : null,
];

export const CreatePasswordError = (
  errors: ValidationErrors | null,
): string => {
  const error = errorsToError(errors);
  switch (error) {
    case 'required':
      return 'Password is required';
    case 'minlength':
      return 'Use at least 4 characters';
    case 'maxlength':
      return 'Use no more than 1,024 characters';
    case 'maxbytes':
      return `Use at most ${MaxPasswordBytes} bytes. Some characters take more than one byte`;
    case 'compare':
      return 'Passwords do not match';
    default:
      return 'Invalid password';
  }
};
