import { IsString, IsUUID, Matches, MaxLength } from 'class-validator';

/** A DOI as Crossref prints it: 10.<registrant>/<suffix>, with no spaces, no query, no fragment, and no `.` or `..` path parts. */
export const DOI =
  /^10\.\d{4,9}(\.\d+)*\/(?!\.{1,2}(\/|$))(?!.*\/\.{1,2}(\/|$))[^\s?#]+$/;

/** Fetches an open-access paper by DOI into a chat. The person is the signed-in one, never a field in the body. */
export class FetchDoiDto {
  @IsString({ message: 'Give the DOI of the paper, such as 10.1000/xyz123.' })
  @MaxLength(300, { message: 'That DOI is too long.' })
  @Matches(DOI, {
    message: 'That is not a DOI. Use one such as 10.1000/xyz123.',
  })
  doi: string;

  @IsUUID('all', { message: 'Say which chat to add the paper to.' })
  chatId: string;
}

export interface DoiMetadata {
  doi: string;
  title: string;
  authors: string[];
  published: string;
  abstract?: string;
  url: string;
  pdfUrl?: string;
  journal?: string;
}
