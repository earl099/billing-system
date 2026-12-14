import { Route } from '@angular/router'
import { authGuard } from '@guards/auth-guard'
import { LsiBillingComponent } from './lsi-billing/lsi-billing'

export const LSI_ROUTES: Route[] = [
  { path: '', redirectTo: 'billing', pathMatch: 'full' },
  { path: 'billing', component: LsiBillingComponent, canActivate: [authGuard] },
  { path: 'create', redirectTo: 'billing' },
]
