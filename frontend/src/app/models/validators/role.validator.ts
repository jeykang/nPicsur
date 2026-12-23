import { ValidationErrors, Validators } from '@angular/forms';
import { errorsToError } from './util.validator';

export const RoleNameValidators = [
  Validators.minLength(4),
  Validators.maxLength(32),
  Validators.pattern('^[a-zA-Z0-9]+$'),
];

export const CreateRoleNameError = (
  errors: ValidationErrors | null,
): string => {
  const error = errorsToError(errors);
  switch (error) {
    case 'required':
      return 'Role name is required';
    case 'minlength':
      return 'Use at least 4 characters';
    case 'maxlength':
      return 'Use no more than 32 characters';
    case 'pattern':
      return 'Use only A–Z, a–z, and 0–9';
    default:
      return 'Invalid role name';
  }
};
