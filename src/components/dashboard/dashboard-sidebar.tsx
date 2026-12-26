import { ChevronDown, LogOut } from "lucide-react";
import Link from "next/link";
import { PaperboyLogo } from "@/components/brand/paperboy-logo";
import {
  DashboardNavigation,
  type DashboardNavItem,
} from "@/components/dashboard/dashboard-navigation";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { ActionButton } from "@/components/ui/submit-button";
import { can, type OrgPermission, type OrgRole } from "@/lib/authorization";

type DashboardSidebarProps = {
  email: string;
  image?: string | null;
  name: string;
  organizationName: string;
  role: OrgRole;
  signOutAction: () => Promise<void>;
};

/** `needs` leaves out a page that would only turn this person away. */
const navItems: (DashboardNavItem & { needs?: OrgPermission })[] = [
  { href: "/app", icon: "overview", label: "Overview" },
  { href: "/app/logs", icon: "emails", label: "Emails" },
  { href: "/app/received", icon: "received", label: "Received" },
  { href: "/app/templates", icon: "templates", label: "Templates" },
  { href: "/app/audiences", icon: "audiences", label: "Lists" },
  { href: "/app/broadcasts", icon: "broadcasts", label: "Broadcasts" },
  { href: "/app/suppressions", icon: "suppressions", label: "Suppressions" },
  { href: "/app/api-keys", icon: "keys", label: "API Keys", needs: "apiKeys.read" },
  { href: "/app/webhooks", icon: "webhooks", label: "Webhooks", needs: "webhooks.read" },
  { href: "/app/docs", icon: "docs", label: "API docs" },
  { href: "/app/settings", icon: "settings", label: "Settings" },
];

function safeAvatarSrc(image?: string | null): string | null {
  if (!image) return null;
  const trimmed = image.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function initials(value: string): string {
  const letters = value
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => Array.from(part)[0]?.toUpperCase() ?? "")
    .join("");
  return letters || "PB";
}

/**
 * Renders shared navigation and account content for the desktop sidebar and mobile
 * drawer; the surrounding layout controls placement. Shows the supplied organization
 * name and user email, with the supplied image or organization-initials avatar fallback.
 * The account menu shows the user's name, links to organization management, and
 * submits the sign-out form to the supplied `signOutAction`.
 */
export function DashboardSidebar({
  email,
  image,
  name,
  organizationName,
  role,
  signOutAction,
}: DashboardSidebarProps) {
  const avatarSrc = safeAvatarSrc(image);
  const items = navItems.filter(({ needs }) => !needs || can(role, needs));
  return (
    <div className="dashboard-sidebar-inner">
      <PaperboyLogo />
      <DashboardNavigation items={items} />

      <div className="dashboard-sidebar-lower">

        <details className="sidebar-account">
          <summary>
            <Avatar>
              {avatarSrc ? <AvatarImage alt="" src={avatarSrc} /> : null}
              <AvatarFallback>{initials(organizationName)}</AvatarFallback>
            </Avatar>
            <span className="sidebar-account-copy">
              <strong>{organizationName}</strong>
              <small>{email}</small>
            </span>
            <ChevronDown aria-hidden="true" strokeWidth={1.6} />
          </summary>
          <div className="sidebar-account-menu">
            <p>Signed in as {name}</p>
            <Link href="/app/organization">Manage organisation</Link>
            <form action={signOutAction}>
              <ActionButton>
                <LogOut aria-hidden="true" strokeWidth={1.6} />
                Sign out
              </ActionButton>
            </form>
          </div>
        </details>
      </div>
    </div>
  );
}
