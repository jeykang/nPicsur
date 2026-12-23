export const AlphaNumericRegex = /^[a-zA-Z0-9]+$/;
// SemVer 2.0 prohibits leading zeroes in numeric release and prerelease fields.
const versionNumber = /(?:0|[1-9]\d*)/.source;
const prerelease = `(?:${versionNumber}|\\d*[A-Za-z-][A-Za-z0-9-]*)`;
export const SemVerRegex = new RegExp(
  `^${versionNumber}\\.${versionNumber}\\.${versionNumber}` +
    `(?:-${prerelease}(?:\\.${prerelease})*)?` +
    /(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/.source,
);
export const URLRegex =
  /((([A-Za-z]{3,9}:(?:\/\/)?)(?:[\-;:&=\+\$,\w]+@)?(?:[A-Za-z0-9\.\-]+|\[[0-9A-Fa-f:\.]+\])|(?:www\.|[\-;:&=\+\$,\w]+@)[A-Za-z0-9\.\-]+)((?:\/[\+~%\/\.\w\-_]*)?\??(?:[\-\+=&;%@\.\w_]*)#?(?:[\.\!\/\\\w]*))?)/;
export const UUIDRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
