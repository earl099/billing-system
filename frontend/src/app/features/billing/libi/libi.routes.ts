import { Route } from '@angular/router'
import { authGuard } from '@guards/auth-guard'
import { LibiBillingComponent } from './libi-billing/libi-billing'

export const LIBI_ROUTES: Route[] = [
  { path: '', redirectTo: 'billing', pathMatch: 'full' },
  { path: 'billing', component: LibiBillingComponent, canActivate: [authGuard] },
  { path: 'create', redirectTo: 'billing' },
]
