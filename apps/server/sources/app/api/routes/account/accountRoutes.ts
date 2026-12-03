import { type Fastify } from "../../types";
import { registerAccountProfileRoute } from "./registerAccountProfileRoute";
import { registerAccountIdentityVisibilityRoute } from "./registerAccountIdentityVisibilityRoute";
import { registerAccountUsernameRoute } from "./registerAccountUsernameRoute";
import { registerAccountSettingsRoutes } from "./registerAccountSettingsRoutes";
import { registerAccountMemoryRoutes } from './registerAccountMemoryRoutes';
import { registerAccountSettingsHistoryRoutes } from "./registerAccountSettingsHistoryRoutes";
import { registerAccountUsageRoutes } from "./registerAccountUsageRoutes";
import { registerAccountEncryptionRoutes } from "./registerAccountEncryptionRoutes";
import { registerAccountEncryptionMigrateRoutes } from "./registerAccountEncryptionMigrateRoutes";
import { registerAccountActivityBadgeSnapshotRoute } from "./registerAccountActivityBadgeSnapshotRoute";
import { createServerFeatureGatedRouteApp } from "@/app/features/catalog/serverFeatureGate";
import { registerAccountPetLibraryRoutes } from "@/app/pets/accountPetLibraryRoutes";
import { registerSessionDraftRoutes } from "@/app/account/sessionDrafts/registerSessionDraftRoutes";
import { registerManagedAccountRoutes } from '@/app/account/managedAccounts/routes';
import { registerAccountPlanRoute } from "@/app/plans/registerAccountPlanRoute";

export function accountRoutes(app: Fastify): void {
    registerManagedAccountRoutes(app);
    registerAccountProfileRoute(app);
    registerAccountIdentityVisibilityRoute(app);
    registerAccountUsernameRoute(app);
    registerAccountSettingsRoutes(app);
    registerAccountMemoryRoutes(createServerFeatureGatedRouteApp(app, 'memory.search'));
    registerAccountSettingsHistoryRoutes(app);
    registerAccountEncryptionRoutes(app);
    registerAccountEncryptionMigrateRoutes(app);
    registerAccountUsageRoutes(app);
    registerAccountActivityBadgeSnapshotRoute(app);
    registerAccountPetLibraryRoutes(createServerFeatureGatedRouteApp(app, "pets.sync"));
    registerSessionDraftRoutes(createServerFeatureGatedRouteApp(app, "sessions.drafts"));
    registerAccountPlanRoute(app);
}
