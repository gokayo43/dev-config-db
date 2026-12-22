/** A session that has a table open, as the program's database user may see it. */
export interface Holder {
  readonly table: string;
  /** The id `KILL` takes. */
  readonly connection: number;
  readonly user: string;
  readonly host: string;
}

/** Where a run ended. Statement 0 is the file as a whole. */
export interface Place {
  readonly file: string;
  readonly statement: number;
}

interface Explained extends Place {
  /** What the runner knows and what there is to do, as a paragraph a person can act on. */
  readonly text: string;
}

export interface Busy extends Explained {
  readonly kind: "busy";
  readonly tables: readonly string[];
  /** Nothing where the database user may not read which sessions there are. */
  readonly holders: readonly Holder[] | null;
}

/** The statement may be repaired in its own file. `text` says whether it can have left anything behind. */
export interface Refused extends Explained {
  readonly kind: "refused";
  readonly error: { readonly errno: number; readonly message: string };
}

export interface NeedsPerson extends Explained {
  readonly kind: "needs-person";
}

export type Outcome =
  | { readonly kind: "up-to-date" }
  /** The caller's signal ended it, between two units or in a wait. */
  | { readonly kind: "stopped" }
  | Busy
  | Refused
  | NeedsPerson;

export type Event =
  | { readonly kind: "waiting"; readonly for: "another runner" | "the database" }
  | {
      readonly kind: "waiting";
      readonly for: "a busy table";
      readonly tables: readonly string[];
      /** Nothing where the database user may not read which sessions there are. */
      readonly holders: readonly Holder[] | null;
    }
  /** Told before every try, so also after each wait. */
  | {
      readonly kind: "running";
      readonly file: string;
      readonly statement: number;
      /** How many statements the file has. */
      readonly count: number;
    }
  | { readonly kind: "finished"; readonly file: string };
