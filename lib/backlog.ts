import type { SourcePerson } from "./sources/types";

/** An issue that blocks a backlog issue, as its source shows it. */
export type Blocker = {
  externalId: string;
  key: string;
  title: string;
  url: string;
  /** The source's name for its state, such as "In Progress". */
  state: string;
  /** True once the blocker is closed (done, canceled or a duplicate); it no longer blocks. */
  done: boolean;
  assignee: SourcePerson | null;
  /** Whether it carries the factory label: the factory works it, not a person. */
  factory: boolean;
};
