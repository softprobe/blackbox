import type { User } from "@supabase/supabase-js";

export type UserProfileView = {
  name: string;
  email: string;
  initials: string;
};

function metadataText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function toUserProfileView(user: Pick<User, "email" | "user_metadata">): UserProfileView {
  const email = metadataText(user.email);
  const metadata = user.user_metadata ?? {};
  const name =
    metadataText(metadata.full_name) ||
    metadataText(metadata.name) ||
    email.split("@", 1)[0] ||
    "Account";
  const words = name.split(/\s+/).filter(Boolean);
  const initials =
    (words.length > 1
      ? `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}`
      : name.slice(0, 2)
    ).toUpperCase() || "AC";

  return { name, email, initials };
}
