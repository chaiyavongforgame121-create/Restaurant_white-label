// Domain types aligned to implementation.md schema. Mock-level for now,
// to be replaced with auto-generated types from Supabase when DB is live.

import type { DistanceUnit } from '../utils/format';

export type Locale = 'en';

export type LocalizedText = Partial<Record<Locale, string>>;

export interface Restaurant {
  id: string;
  slug: string;
  name: string;
  brandSettings: TenantTheme;
}

export interface Branch {
  id: string;
  restaurantId: string;
  slug: string;
  name: string;
  address: string;
  geoLocation: { lat: number; lng: number };
  themeOverride?: Partial<TenantTheme>;
  settings: BranchSettings;
  isActive: boolean;
}

export interface TenantTheme {
  logoUrl?: string;
  brandName?: string;
  primaryColor?: string;
  secondaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
  textColor?: string;
  fontFamily?: string;
  borderRadius?: string;
  menuLayout?: 'grid' | 'list' | 'cards' | 'magazine';
  heroImageUrl?: string;
  heroTitle?: LocalizedText;
  heroSubtitle?: LocalizedText;
}

export interface BranchSettings {
  currency: string;
  salesTaxRate?: number;
  deliveryRadiusKm: number;
  driverSearchRadiusKm?: number;
  driverDispatchTimeoutSeconds?: number;
  serviceFeePercent?: number;
  timezone?: string;
  /** branches.settings.distance_unit, display only (distances stay stored in km). Absent = 'mi'. */
  distanceUnit?: DistanceUnit;
  /** branches.settings.courier_mode: when outside couriers deliver. Absent = 'off'. */
  courierMode?: 'off' | 'own_first' | 'courier_only' | 'manual';
}

export interface MenuCategory {
  id: string;
  branchId: string;
  name: string;
  nameTranslations?: LocalizedText;
  displayOrder: number;
  iconEmoji?: string;
  /** menu_categories.menu_scope: where the category is sold. Absent = 'regular'. */
  menuScope?: 'regular' | 'catering' | 'both';
}

export type DietaryTag = 'vegan' | 'halal' | 'spicy' | 'gluten-free' | 'new' | 'chef-pick';

export interface MenuItem {
  id: string;
  branchId: string;
  categoryId: string;
  name: string;
  nameTranslations?: LocalizedText;
  description?: string;
  descriptionTranslations?: LocalizedText;
  price: number;
  imageUrl: string | null;
  isRecommended?: boolean;
  isNew?: boolean;
  dietaryTags?: DietaryTag[];
  /** Free-form allergen / ingredient concerns the merchant flags (e.g. "Peanuts", "Shellfish"). */
  allergens?: string[];
  rating?: number;
  reviewCount?: number;
  prepTimeMinutes?: number;
  calories?: number;
  /** Optional nutrition (menu_items columns); absent when the merchant has not filled it in. */
  servingSize?: string;
  proteinG?: number;
  carbsG?: number;
  fatG?: number;
  sodiumMg?: number;
  sugarG?: number;
  /** The dish's place in its category (menu_items.display_order), which bills list lines by too. */
  displayOrder?: number;
  /** When happy hour applies, `price` is the discounted price and `listPrice` is the original. */
  listPrice?: number;
  saleLabel?: string;
  /** True when the stock counter has run out, or the branch has 86'd the item by hand. */
  outOfStock?: boolean;
  /** True when the stock counter alone has run out, whatever the 86 says. */
  stockOut?: boolean;
  /**
   * When a hand-set 86 (menu_items.sold_out_until) lifts, as an ISO timestamp; null when the item
   * is not 86'd or the 86 has already expired. The dish is sold out until then whatever its count.
   */
  soldOutUntil?: string | null;
  /**
   * False for a dish the merchant has taken off sale — a fresh duplicate, or one switched off.
   * Only the back office asks for these; the storefront query filters them out entirely.
   */
  isActive?: boolean;
  /** menu_items.sell_unit. Absent = 'item'. Unnamed: utils/catering.ts exports the name SellUnit. */
  sellUnit?: 'item' | 'piece' | 'box' | 'tray' | 'set' | 'per_person';
  /** How many people one unit feeds; absent when the merchant has not filled it in. */
  serves?: number;
  /** The fewest a diner may order. Absent = 1. */
  minQty?: number;
  /** Hours of notice the dish needs. Absent = 0. */
  leadHours?: number;
}

export type OrderChannel = 'dine_in' | 'pickup' | 'delivery' | 'qr_ordering';

export type OrderStatus =
  | 'pending'
  | 'confirmed'
  | 'preparing'
  | 'ready'
  | 'out_for_delivery'
  | 'completed'
  | 'cancelled'
  | 'refunded';

export interface OrderItem {
  menuItemId: string;
  name: string;
  unitPrice: number;
  quantity: number;
  notes?: string;
  imageUrl?: string;
}

export interface Order {
  id: string;
  orderNumber: string;
  branchId: string;
  channel: OrderChannel;
  status: OrderStatus;
  items: OrderItem[];
  subtotal: number;
  deliveryFee: number;
  tax: number;
  total: number;
  customerName?: string;
  customerPhone?: string;
  deliveryAddress?: string;
  createdAt: string;
  estimatedReadyAt?: string;
}

// Driver domain
export type DriverStatus = 'offline' | 'online' | 'on_delivery' | 'cooldown';

export interface Driver {
  id: string;
  fullName: string;
  phone: string;
  vehicleType: 'motorcycle' | 'car' | 'bicycle';
  vehiclePlate: string;
  status: DriverStatus;
  rating: number;
  totalDeliveries: number;
  earningsToday: number;
  earningsWeek: number;
  avatarUrl?: string;
}

export interface Dispatch {
  id: string;
  orderId: string;
  orderNumber: string;
  branchName: string;
  branchAddress: string;
  customerName: string;
  customerAddress: string;
  distanceKm: number;
  estimatedDurationMin: number;
  earnings: number;
  itemsSummary: string;
  timeoutSeconds: number;
  pickupLocation: { lat: number; lng: number };
  dropoffLocation: { lat: number; lng: number };
}
