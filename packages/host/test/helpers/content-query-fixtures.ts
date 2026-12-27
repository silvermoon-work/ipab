export const invalidContentQueries = [
  "root=head&path=%2F%GG",
  "root=head&path=%2F%FF",
  "root=head&path=%2F%00",
  "root=head&path=%2F..%2Fa",
  "root=head&path=%2Fa%2F%2Fb",
  "root=head&path=%2Fa&path=%2Fb",
  "root=head&path=%2Fa&%70ath=%2Fb",
  "root=head&root=head&path=%2Fa",
  "path=%2Fa",
  "root=head",
  "root=head&path=/c#d",
] as const;
