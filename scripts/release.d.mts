export interface ReleaseInput {
  version: string;
  lockVersion: string;
  existingTags: string[];
  changelog: string;
}
export interface ReleasePlan {
  tag: string;
  prerelease: boolean;
  notes: string;
}
export function planRelease(input: ReleaseInput): ReleasePlan;
