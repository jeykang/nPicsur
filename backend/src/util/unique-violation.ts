// Whether saving something failed as there is one with the same unique value,
// which can have been added after checking that there was none
export function IsUniqueViolation(e: any): boolean {
  // Postgres' error code for it
  return e?.code === '23505';
}
