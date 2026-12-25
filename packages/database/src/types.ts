export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.5"
  }
  public: {
    Tables: {
      abandoned_carts: {
        Row: {
          branch_id: string | null
          cart: NonNullable<Json>
          created_at: string | null
          customer_email: string | null
          id: string
          notified_at: string | null
          recovered_order_id: string | null
          subtotal: number
          updated_at: string | null
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          branch_id?: string | null
          cart: NonNullable<Json>
          created_at?: string | null
          customer_email?: string | null
          id?: string
          notified_at?: string | null
          recovered_order_id?: string | null
          subtotal?: number
          updated_at?: string | null
          user_id?: string | null
        }
        Update: {
          branch_id?: string | null
          cart?: NonNullable<Json>
          created_at?: string | null
          customer_email?: string | null
          id?: string
          notified_at?: string | null
          recovered_order_id?: string | null
          subtotal?: number
          updated_at?: string | null
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "abandoned_carts_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "abandoned_carts_recovered_order_id_fkey"
            columns: ["recovered_order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      audit_logs: {
        Row: {
          action: string
          actor_id: string | null
          actor_type: string
          branch_id: string | null
          created_at: string
          entity_id: string | null
          entity_type: string | null
          id: string
          ip_address: unknown
          metadata: NonNullable<Json>
          restaurant_id: string | null
          user_agent: string | null
        }
        ComputedFields: never
        Insert: {
          action: string
          actor_id?: string | null
          actor_type: string
          branch_id?: string | null
          created_at?: string
          entity_id?: string | null
          entity_type?: string | null
          id?: string
          ip_address?: unknown
          metadata?: NonNullable<Json>
          restaurant_id?: string | null
          user_agent?: string | null
        }
        Update: {
          action?: string
          actor_id?: string | null
          actor_type?: string
          branch_id?: string | null
          created_at?: string
          entity_id?: string | null
          entity_type?: string | null
          id?: string
          ip_address?: unknown
          metadata?: NonNullable<Json>
          restaurant_id?: string | null
          user_agent?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "audit_logs_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "audit_logs_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      billing_charges: {
        Row: {
          amount: number
          branch_id: string | null
          code: string
          created_at: string
          created_by: string | null
          discount_amount: number
          discount_code: string | null
          id: string
          net_amount: number
          paid_at: string | null
          request_id: string | null
          restaurant_id: string
          status: string
          stripe_invoice_id: string | null
        }
        ComputedFields: never
        Insert: {
          amount: number
          branch_id?: string | null
          code: string
          created_at?: string
          created_by?: string | null
          discount_amount?: number
          discount_code?: string | null
          id?: string
          net_amount: number
          paid_at?: string | null
          request_id?: string | null
          restaurant_id: string
          status: string
          stripe_invoice_id?: string | null
        }
        Update: {
          amount?: number
          branch_id?: string | null
          code?: string
          created_at?: string
          created_by?: string | null
          discount_amount?: number
          discount_code?: string | null
          id?: string
          net_amount?: number
          paid_at?: string | null
          request_id?: string | null
          restaurant_id?: string
          status?: string
          stripe_invoice_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "billing_charges_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "billing_charges_request_id_fkey"
            columns: ["request_id"]
            isOneToOne: false
            referencedRelation: "billing_requests"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "billing_charges_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      billing_discount_codes: {
        Row: {
          applies_to_monthly: boolean
          code: string
          created_at: string
          created_by: string | null
          description: string | null
          ends_at: string | null
          id: string
          is_active: boolean
          kind: string
          max_redemptions: number | null
          monthly_months: number | null
          per_restaurant_limit: number
          product_codes: string[]
          redemption_count: number
          starts_at: string
          updated_at: string
          value: number
        }
        ComputedFields: never
        Insert: {
          applies_to_monthly?: boolean
          code: string
          created_at?: string
          created_by?: string | null
          description?: string | null
          ends_at?: string | null
          id?: string
          is_active?: boolean
          kind: string
          max_redemptions?: number | null
          monthly_months?: number | null
          per_restaurant_limit?: number
          product_codes?: string[]
          redemption_count?: number
          starts_at?: string
          updated_at?: string
          value: number
        }
        Update: {
          applies_to_monthly?: boolean
          code?: string
          created_at?: string
          created_by?: string | null
          description?: string | null
          ends_at?: string | null
          id?: string
          is_active?: boolean
          kind?: string
          max_redemptions?: number | null
          monthly_months?: number | null
          per_restaurant_limit?: number
          product_codes?: string[]
          redemption_count?: number
          starts_at?: string
          updated_at?: string
          value?: number
        }
        Relationships: []
      }
      billing_discount_redemptions: {
        Row: {
          amount_off: number
          code_id: string
          id: string
          monthly_amount_off: number
          monthly_months: number | null
          redeemed_at: string
          request_id: string | null
          restaurant_id: string | null
          status: string
        }
        ComputedFields: never
        Insert: {
          amount_off: number
          code_id: string
          id?: string
          monthly_amount_off?: number
          monthly_months?: number | null
          redeemed_at?: string
          request_id?: string | null
          restaurant_id?: string | null
          status?: string
        }
        Update: {
          amount_off?: number
          code_id?: string
          id?: string
          monthly_amount_off?: number
          monthly_months?: number | null
          redeemed_at?: string
          request_id?: string | null
          restaurant_id?: string | null
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "billing_discount_redemptions_code_id_fkey"
            columns: ["code_id"]
            isOneToOne: false
            referencedRelation: "billing_discount_codes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "billing_discount_redemptions_request_id_fkey"
            columns: ["request_id"]
            isOneToOne: false
            referencedRelation: "billing_requests"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "billing_discount_redemptions_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      billing_entitlements: {
        Row: {
          addons: string[]
          branch_seats: number
          computed_at: string
          entitled_through: string | null
          features: NonNullable<Json>
          monthly_total: number
          plan_code: string
          restaurant_id: string
          status: string
          trial_ends_at: string | null
        }
        ComputedFields: never
        Insert: {
          addons?: string[]
          branch_seats?: number
          computed_at?: string
          entitled_through?: string | null
          features?: NonNullable<Json>
          monthly_total?: number
          plan_code?: string
          restaurant_id: string
          status?: string
          trial_ends_at?: string | null
        }
        Update: {
          addons?: string[]
          branch_seats?: number
          computed_at?: string
          entitled_through?: string | null
          features?: NonNullable<Json>
          monthly_total?: number
          plan_code?: string
          restaurant_id?: string
          status?: string
          trial_ends_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "billing_entitlements_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: true
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      billing_events: {
        Row: {
          created_at: string
          id: string
          level: string
          note: string | null
          payload: Json | null
          restaurant_id: string | null
          stripe_event_id: string | null
          type: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          level?: string
          note?: string | null
          payload?: Json | null
          restaurant_id?: string | null
          stripe_event_id?: string | null
          type: string
        }
        Update: {
          created_at?: string
          id?: string
          level?: string
          note?: string | null
          payload?: Json | null
          restaurant_id?: string | null
          stripe_event_id?: string | null
          type?: string
        }
        Relationships: [
          {
            foreignKeyName: "billing_events_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      billing_invoices: {
        Row: {
          amount_due: number
          amount_paid: number
          attempt_count: number
          billing_reason: string | null
          created_at: string
          currency: string
          hosted_invoice_url: string | null
          id: string
          paid_at: string | null
          period_end: string | null
          period_start: string | null
          restaurant_id: string
          status: string
          stripe_invoice_id: string
          stripe_subscription_id: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount_due?: number
          amount_paid?: number
          attempt_count?: number
          billing_reason?: string | null
          created_at?: string
          currency?: string
          hosted_invoice_url?: string | null
          id?: string
          paid_at?: string | null
          period_end?: string | null
          period_start?: string | null
          restaurant_id: string
          status: string
          stripe_invoice_id: string
          stripe_subscription_id?: string | null
          updated_at?: string
        }
        Update: {
          amount_due?: number
          amount_paid?: number
          attempt_count?: number
          billing_reason?: string | null
          created_at?: string
          currency?: string
          hosted_invoice_url?: string | null
          id?: string
          paid_at?: string | null
          period_end?: string | null
          period_start?: string | null
          restaurant_id?: string
          status?: string
          stripe_invoice_id?: string
          stripe_subscription_id?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "billing_invoices_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      billing_products: {
        Row: {
          code: string
          created_at: string
          currency: string
          description: string | null
          features: NonNullable<Json>
          included_seats: number
          is_active: boolean
          is_quantity: boolean
          kind: string
          monthly_price: number
          name: string
          one_time_price: number
          seats_per_unit: number
          sort_order: number
          stripe_price_id: string | null
          trial_days: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          code: string
          created_at?: string
          currency?: string
          description?: string | null
          features?: NonNullable<Json>
          included_seats?: number
          is_active?: boolean
          is_quantity?: boolean
          kind: string
          monthly_price?: number
          name: string
          one_time_price?: number
          seats_per_unit?: number
          sort_order?: number
          stripe_price_id?: string | null
          trial_days?: number
          updated_at?: string
        }
        Update: {
          code?: string
          created_at?: string
          currency?: string
          description?: string | null
          features?: NonNullable<Json>
          included_seats?: number
          is_active?: boolean
          is_quantity?: boolean
          kind?: string
          monthly_price?: number
          name?: string
          one_time_price?: number
          seats_per_unit?: number
          sort_order?: number
          stripe_price_id?: string | null
          trial_days?: number
          updated_at?: string
        }
        Relationships: []
      }
      billing_requests: {
        Row: {
          addons: string[]
          auto_approved: boolean
          branch_seats: number
          created_at: string
          decided_at: string | null
          decided_by: string | null
          decision_note: string | null
          delivery_branch_ids: string[]
          discount_amount: number
          discount_code: string | null
          id: string
          monthly_discount: number
          monthly_discount_months: number | null
          monthly_total: number
          note: string | null
          one_time_total: number
          paid_at: string | null
          plan_code: string
          rail: string
          requested_by: string | null
          restaurant_id: string
          status: string
          stripe_change_started_at: string | null
          stripe_checkout_session_id: string | null
          stripe_invoice_id: string | null
          stripe_invoice_marked_at: string | null
          stripe_invoice_url: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          addons?: string[]
          auto_approved?: boolean
          branch_seats?: number
          created_at?: string
          decided_at?: string | null
          decided_by?: string | null
          decision_note?: string | null
          delivery_branch_ids?: string[]
          discount_amount?: number
          discount_code?: string | null
          id?: string
          monthly_discount?: number
          monthly_discount_months?: number | null
          monthly_total?: number
          note?: string | null
          one_time_total?: number
          paid_at?: string | null
          plan_code: string
          rail?: string
          requested_by?: string | null
          restaurant_id: string
          status?: string
          stripe_change_started_at?: string | null
          stripe_checkout_session_id?: string | null
          stripe_invoice_id?: string | null
          stripe_invoice_marked_at?: string | null
          stripe_invoice_url?: string | null
          updated_at?: string
        }
        Update: {
          addons?: string[]
          auto_approved?: boolean
          branch_seats?: number
          created_at?: string
          decided_at?: string | null
          decided_by?: string | null
          decision_note?: string | null
          delivery_branch_ids?: string[]
          discount_amount?: number
          discount_code?: string | null
          id?: string
          monthly_discount?: number
          monthly_discount_months?: number | null
          monthly_total?: number
          note?: string | null
          one_time_total?: number
          paid_at?: string | null
          plan_code?: string
          rail?: string
          requested_by?: string | null
          restaurant_id?: string
          status?: string
          stripe_change_started_at?: string | null
          stripe_checkout_session_id?: string | null
          stripe_invoice_id?: string | null
          stripe_invoice_marked_at?: string | null
          stripe_invoice_url?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "billing_requests_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      billing_stripe_customers: {
        Row: {
          card_brand: string | null
          card_exp_month: number | null
          card_exp_year: number | null
          card_last4: string | null
          restaurant_id: string
          stripe_customer_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          card_brand?: string | null
          card_exp_month?: number | null
          card_exp_year?: number | null
          card_last4?: string | null
          restaurant_id: string
          stripe_customer_id: string
          updated_at?: string
        }
        Update: {
          card_brand?: string | null
          card_exp_month?: number | null
          card_exp_year?: number | null
          card_last4?: string | null
          restaurant_id?: string
          stripe_customer_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "billing_stripe_customers_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: true
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      billing_subscription_discounts: {
        Row: {
          code: string
          code_id: string | null
          created_at: string
          ended_at: string | null
          ends_at: string | null
          id: string
          kind: string
          months: number | null
          request_id: string | null
          restaurant_id: string
          starts_at: string
          value: number
        }
        ComputedFields: never
        Insert: {
          code: string
          code_id?: string | null
          created_at?: string
          ended_at?: string | null
          ends_at?: string | null
          id?: string
          kind: string
          months?: number | null
          request_id?: string | null
          restaurant_id: string
          starts_at?: string
          value: number
        }
        Update: {
          code?: string
          code_id?: string | null
          created_at?: string
          ended_at?: string | null
          ends_at?: string | null
          id?: string
          kind?: string
          months?: number | null
          request_id?: string | null
          restaurant_id?: string
          starts_at?: string
          value?: number
        }
        Relationships: [
          {
            foreignKeyName: "billing_subscription_discounts_code_id_fkey"
            columns: ["code_id"]
            isOneToOne: false
            referencedRelation: "billing_discount_codes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "billing_subscription_discounts_request_id_fkey"
            columns: ["request_id"]
            isOneToOne: false
            referencedRelation: "billing_requests"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "billing_subscription_discounts_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      birthday_rewards: {
        Row: {
          branch_id: string
          customer_id: string
          id: string
          issued_at: string | null
          points: number
          year: number
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          customer_id: string
          id?: string
          issued_at?: string | null
          points: number
          year: number
        }
        Update: {
          branch_id?: string
          customer_id?: string
          id?: string
          issued_at?: string | null
          points?: number
          year?: number
        }
        Relationships: [
          {
            foreignKeyName: "birthday_rewards_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "birthday_rewards_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
        ]
      }
      branch_addons: {
        Row: {
          active: boolean
          branch_id: string
          code: string
          unlocked_at: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          active?: boolean
          branch_id: string
          code: string
          unlocked_at?: string
          updated_at?: string
        }
        Update: {
          active?: boolean
          branch_id?: string
          code?: string
          unlocked_at?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "branch_addons_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      branch_closures: {
        Row: {
          branch_id: string
          created_at: string
          created_by: string | null
          ends_at: string
          id: string
          reason: string | null
          starts_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string
          created_by?: string | null
          ends_at: string
          id?: string
          reason?: string | null
          starts_at: string
        }
        Update: {
          branch_id?: string
          created_at?: string
          created_by?: string | null
          ends_at?: string
          id?: string
          reason?: string | null
          starts_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "branch_closures_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      branch_delivery_hours: {
        Row: {
          branch_id: string
          closes_at: string
          created_at: string
          day_of_week: number
          id: string
          opens_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          closes_at: string
          created_at?: string
          day_of_week: number
          id?: string
          opens_at: string
        }
        Update: {
          branch_id?: string
          closes_at?: string
          created_at?: string
          day_of_week?: number
          id?: string
          opens_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "branch_delivery_hours_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      branch_hours: {
        Row: {
          branch_id: string
          closes_at: string
          day_of_week: number
          id: string
          opens_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          closes_at: string
          day_of_week: number
          id?: string
          opens_at: string
        }
        Update: {
          branch_id?: string
          closes_at?: string
          day_of_week?: number
          id?: string
          opens_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "branch_hours_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      branch_loyalty_settings: {
        Row: {
          branch_id: string
          restaurant_id: string
          settings: NonNullable<Json>
          updated_at: string
          updated_by: string | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          restaurant_id: string
          settings?: NonNullable<Json>
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          branch_id?: string
          restaurant_id?: string
          settings?: NonNullable<Json>
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "branch_loyalty_settings_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: true
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "branch_loyalty_settings_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      branch_payment_accounts: {
        Row: {
          branch_id: string
          charges_enabled: boolean
          created_at: string
          details_submitted: boolean
          disabled_reason: string | null
          payouts_enabled: boolean
          requirements_due: string[]
          stripe_account_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          charges_enabled?: boolean
          created_at?: string
          details_submitted?: boolean
          disabled_reason?: string | null
          payouts_enabled?: boolean
          requirements_due?: string[]
          stripe_account_id: string
          updated_at?: string
        }
        Update: {
          branch_id?: string
          charges_enabled?: boolean
          created_at?: string
          details_submitted?: boolean
          disabled_reason?: string | null
          payouts_enabled?: boolean
          requirements_due?: string[]
          stripe_account_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "branch_payment_accounts_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: true
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      branch_pickup_hours: {
        Row: {
          branch_id: string
          closes_at: string
          created_at: string
          day_of_week: number
          id: string
          opens_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          closes_at: string
          created_at?: string
          day_of_week: number
          id?: string
          opens_at: string
        }
        Update: {
          branch_id?: string
          closes_at?: string
          created_at?: string
          day_of_week?: number
          id?: string
          opens_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "branch_pickup_hours_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      branch_schedule_hours: {
        Row: {
          branch_id: string
          closes_at: string
          created_at: string
          day_of_week: number
          id: string
          opens_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          closes_at: string
          created_at?: string
          day_of_week: number
          id?: string
          opens_at: string
        }
        Update: {
          branch_id?: string
          closes_at?: string
          created_at?: string
          day_of_week?: number
          id?: string
          opens_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "branch_schedule_hours_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      branches: {
        Row: {
          address: string | null
          app_icon: Json | null
          brand_id: string | null
          created_at: string
          custom_domain: string | null
          entitled_through: string | null
          favicon_url: string | null
          geo_lat: number | null
          geo_lng: number | null
          geo_location: unknown
          icon_192_url: string | null
          icon_512_url: string | null
          icon_maskable_512_url: string | null
          id: string
          is_active: boolean
          logo_url: string | null
          name: string
          open_hours: NonNullable<Json>
          public_slug: string | null
          restaurant_id: string
          sales_tax_rate: number
          settings: NonNullable<Json>
          slug: string
          theme_override: NonNullable<Json>
          timezone: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          address?: string | null
          app_icon?: Json | null
          brand_id?: string | null
          created_at?: string
          custom_domain?: string | null
          entitled_through?: string | null
          favicon_url?: string | null
          geo_lat?: never
          geo_lng?: never
          geo_location?: unknown
          icon_192_url?: string | null
          icon_512_url?: string | null
          icon_maskable_512_url?: string | null
          id?: string
          is_active?: boolean
          logo_url?: string | null
          name: string
          open_hours?: NonNullable<Json>
          public_slug?: string | null
          restaurant_id: string
          sales_tax_rate?: number
          settings?: NonNullable<Json>
          slug: string
          theme_override?: NonNullable<Json>
          timezone?: string
          updated_at?: string
        }
        Update: {
          address?: string | null
          app_icon?: Json | null
          brand_id?: string | null
          created_at?: string
          custom_domain?: string | null
          entitled_through?: string | null
          favicon_url?: string | null
          geo_lat?: never
          geo_lng?: never
          geo_location?: unknown
          icon_192_url?: string | null
          icon_512_url?: string | null
          icon_maskable_512_url?: string | null
          id?: string
          is_active?: boolean
          logo_url?: string | null
          name?: string
          open_hours?: NonNullable<Json>
          public_slug?: string | null
          restaurant_id?: string
          sales_tax_rate?: number
          settings?: NonNullable<Json>
          slug?: string
          theme_override?: NonNullable<Json>
          timezone?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "branches_brand_id_fkey"
            columns: ["brand_id"]
            isOneToOne: false
            referencedRelation: "brands"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "branches_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      brands: {
        Row: {
          created_at: string
          favicon_url: string | null
          icon_192_url: string | null
          icon_512_url: string | null
          icon_maskable_512_url: string | null
          id: string
          is_default: boolean
          logo_url: string | null
          name: string
          restaurant_id: string
          slug: string
          theme: NonNullable<Json>
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          favicon_url?: string | null
          icon_192_url?: string | null
          icon_512_url?: string | null
          icon_maskable_512_url?: string | null
          id?: string
          is_default?: boolean
          logo_url?: string | null
          name: string
          restaurant_id: string
          slug: string
          theme?: NonNullable<Json>
          updated_at?: string
        }
        Update: {
          created_at?: string
          favicon_url?: string | null
          icon_192_url?: string | null
          icon_512_url?: string | null
          icon_maskable_512_url?: string | null
          id?: string
          is_default?: boolean
          logo_url?: string | null
          name?: string
          restaurant_id?: string
          slug?: string
          theme?: NonNullable<Json>
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "brands_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      cart_shares: {
        Row: {
          branch_id: string
          cart: NonNullable<Json>
          created_at: string | null
          expires_at: string
          host_user_id: string | null
          id: string
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          cart?: NonNullable<Json>
          created_at?: string | null
          expires_at?: string
          host_user_id?: string | null
          id?: string
          updated_at?: string | null
        }
        Update: {
          branch_id?: string
          cart?: NonNullable<Json>
          created_at?: string | null
          expires_at?: string
          host_user_id?: string | null
          id?: string
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "cart_shares_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      catering_quote_versions: {
        Row: {
          created_at: string
          created_by: string | null
          event: Json | null
          id: string
          lines: NonNullable<Json>
          message: string | null
          quote_id: string
          sent_at: string | null
          totals: NonNullable<Json>
          version: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          event?: Json | null
          id?: string
          lines: NonNullable<Json>
          message?: string | null
          quote_id: string
          sent_at?: string | null
          totals: NonNullable<Json>
          version: number
        }
        Update: {
          created_at?: string
          created_by?: string | null
          event?: Json | null
          id?: string
          lines?: NonNullable<Json>
          message?: string | null
          quote_id?: string
          sent_at?: string | null
          totals?: NonNullable<Json>
          version?: number
        }
        Relationships: [
          {
            foreignKeyName: "catering_quote_versions_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "catering_quotes"
            referencedColumns: ["id"]
          },
        ]
      }
      catering_quotes: {
        Row: {
          accepted_version: number | null
          branch_id: string
          cancel_reason: string | null
          cancelled_at: string | null
          cancelled_by: string | null
          channel: string
          created_at: string
          current_version: number | null
          customer_id: string | null
          customer_notes: string | null
          dropoff_lat: number | null
          dropoff_lng: number | null
          equipment: NonNullable<Json>
          event_address: Json | null
          event_at: string
          event_name: string
          expires_at: string | null
          guests: number
          id: string
          onsite_contact_name: string | null
          onsite_contact_phone: string | null
          order_id: string | null
          ready_at: string
          refund_suggestion: Json | null
          reminder_sent_at: string | null
          requester_user_id: string | null
          saved_address_id: string | null
          staff_copy: boolean
          staff_notes: string | null
          status: string
          tip_amount: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          accepted_version?: number | null
          branch_id: string
          cancel_reason?: string | null
          cancelled_at?: string | null
          cancelled_by?: string | null
          channel: string
          created_at?: string
          current_version?: number | null
          customer_id?: string | null
          customer_notes?: string | null
          dropoff_lat?: number | null
          dropoff_lng?: number | null
          equipment?: NonNullable<Json>
          event_address?: Json | null
          event_at: string
          event_name: string
          expires_at?: string | null
          guests: number
          id?: string
          onsite_contact_name?: string | null
          onsite_contact_phone?: string | null
          order_id?: string | null
          ready_at: string
          refund_suggestion?: Json | null
          reminder_sent_at?: string | null
          requester_user_id?: string | null
          saved_address_id?: string | null
          staff_copy?: boolean
          staff_notes?: string | null
          status?: string
          tip_amount?: number
          updated_at?: string
        }
        Update: {
          accepted_version?: number | null
          branch_id?: string
          cancel_reason?: string | null
          cancelled_at?: string | null
          cancelled_by?: string | null
          channel?: string
          created_at?: string
          current_version?: number | null
          customer_id?: string | null
          customer_notes?: string | null
          dropoff_lat?: number | null
          dropoff_lng?: number | null
          equipment?: NonNullable<Json>
          event_address?: Json | null
          event_at?: string
          event_name?: string
          expires_at?: string | null
          guests?: number
          id?: string
          onsite_contact_name?: string | null
          onsite_contact_phone?: string | null
          order_id?: string | null
          ready_at?: string
          refund_suggestion?: Json | null
          reminder_sent_at?: string | null
          requester_user_id?: string | null
          saved_address_id?: string | null
          staff_copy?: boolean
          staff_notes?: string | null
          status?: string
          tip_amount?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "catering_quotes_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "catering_quotes_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "catering_quotes_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "catering_quotes_saved_address_id_fkey"
            columns: ["saved_address_id"]
            isOneToOne: false
            referencedRelation: "customer_addresses"
            referencedColumns: ["id"]
          },
        ]
      }
      combo_items: {
        Row: {
          combo_id: string
          is_swappable: boolean
          menu_item_id: string
          position: number
          quantity: number
          swap_group: string | null
        }
        ComputedFields: never
        Insert: {
          combo_id: string
          is_swappable?: boolean
          menu_item_id: string
          position?: number
          quantity?: number
          swap_group?: string | null
        }
        Update: {
          combo_id?: string
          is_swappable?: boolean
          menu_item_id?: string
          position?: number
          quantity?: number
          swap_group?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "combo_items_combo_id_fkey"
            columns: ["combo_id"]
            isOneToOne: false
            referencedRelation: "combo_sets"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "combo_items_combo_id_fkey"
            columns: ["combo_id"]
            isOneToOne: false
            referencedRelation: "v_active_combos"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "combo_items_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "combo_items_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "v_low_stock_items"
            referencedColumns: ["id"]
          },
        ]
      }
      combo_sets: {
        Row: {
          archived_at: string | null
          branch_id: string
          created_at: string
          description: string | null
          display_order: number
          id: string
          image_url: string | null
          is_active: boolean
          name: string
          total_price: number
        }
        ComputedFields: never
        Insert: {
          archived_at?: string | null
          branch_id: string
          created_at?: string
          description?: string | null
          display_order?: number
          id?: string
          image_url?: string | null
          is_active?: boolean
          name: string
          total_price: number
        }
        Update: {
          archived_at?: string | null
          branch_id?: string
          created_at?: string
          description?: string | null
          display_order?: number
          id?: string
          image_url?: string | null
          is_active?: boolean
          name?: string
          total_price?: number
        }
        Relationships: [
          {
            foreignKeyName: "combo_sets_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      corporate_accounts: {
        Row: {
          billing_address: string | null
          billing_email: string
          blocked_reason: string | null
          cadence: string
          created_at: string
          created_by: string | null
          credit_limit: number
          grace_days: number
          id: string
          language: string
          legal_name: string | null
          name: string
          net_terms_days: number
          notes: string | null
          restaurant_id: string
          status: string
          tax_id: string | null
          unblocked_until: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          billing_address?: string | null
          billing_email: string
          blocked_reason?: string | null
          cadence?: string
          created_at?: string
          created_by?: string | null
          credit_limit: number
          grace_days?: number
          id?: string
          language?: string
          legal_name?: string | null
          name: string
          net_terms_days?: number
          notes?: string | null
          restaurant_id: string
          status?: string
          tax_id?: string | null
          unblocked_until?: string | null
          updated_at?: string
        }
        Update: {
          billing_address?: string | null
          billing_email?: string
          blocked_reason?: string | null
          cadence?: string
          created_at?: string
          created_by?: string | null
          credit_limit?: number
          grace_days?: number
          id?: string
          language?: string
          legal_name?: string | null
          name?: string
          net_terms_days?: number
          notes?: string | null
          restaurant_id?: string
          status?: string
          tax_id?: string | null
          unblocked_until?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "corporate_accounts_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      corporate_charges: {
        Row: {
          account_id: string
          amount: number
          branch_id: string
          created_at: string
          created_by: string | null
          department_id: string
          description: string
          id: string
          invoice_id: string | null
          kind: string
          member_id: string | null
          member_name: string | null
          office_name: string | null
          order_id: string | null
          service_date: string
          subscription_id: string | null
          voided_at: string | null
        }
        ComputedFields: never
        Insert: {
          account_id: string
          amount: number
          branch_id: string
          created_at?: string
          created_by?: string | null
          department_id: string
          description: string
          id?: string
          invoice_id?: string | null
          kind: string
          member_id?: string | null
          member_name?: string | null
          office_name?: string | null
          order_id?: string | null
          service_date: string
          subscription_id?: string | null
          voided_at?: string | null
        }
        Update: {
          account_id?: string
          amount?: number
          branch_id?: string
          created_at?: string
          created_by?: string | null
          department_id?: string
          description?: string
          id?: string
          invoice_id?: string | null
          kind?: string
          member_id?: string | null
          member_name?: string | null
          office_name?: string | null
          order_id?: string | null
          service_date?: string
          subscription_id?: string | null
          voided_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "corporate_charges_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "corporate_accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_charges_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_charges_department_id_fkey"
            columns: ["department_id"]
            isOneToOne: false
            referencedRelation: "corporate_departments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_charges_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "corporate_invoices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_charges_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "corporate_members"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_charges_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_charges_subscription_fkey"
            columns: ["subscription_id"]
            isOneToOne: false
            referencedRelation: "meal_plan_subscriptions"
            referencedColumns: ["id"]
          },
        ]
      }
      corporate_departments: {
        Row: {
          account_id: string
          archived_at: string | null
          created_at: string
          daily_allowance: number | null
          id: string
          is_default: boolean
          monthly_budget: number | null
          name: string
        }
        ComputedFields: never
        Insert: {
          account_id: string
          archived_at?: string | null
          created_at?: string
          daily_allowance?: number | null
          id?: string
          is_default?: boolean
          monthly_budget?: number | null
          name: string
        }
        Update: {
          account_id?: string
          archived_at?: string | null
          created_at?: string
          daily_allowance?: number | null
          id?: string
          is_default?: boolean
          monthly_budget?: number | null
          name?: string
        }
        Relationships: [
          {
            foreignKeyName: "corporate_departments_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "corporate_accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      corporate_invoice_counters: {
        Row: {
          next_value: number
          restaurant_id: string
        }
        ComputedFields: never
        Insert: {
          next_value?: number
          restaurant_id: string
        }
        Update: {
          next_value?: number
          restaurant_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "corporate_invoice_counters_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: true
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      corporate_invoice_payments: {
        Row: {
          amount: number
          created_at: string
          id: string
          invoice_id: string
          method: string
          payment_id: string | null
          recorded_by: string | null
          reference: string | null
          void_reason: string | null
          voided_at: string | null
        }
        ComputedFields: never
        Insert: {
          amount: number
          created_at?: string
          id?: string
          invoice_id: string
          method: string
          payment_id?: string | null
          recorded_by?: string | null
          reference?: string | null
          void_reason?: string | null
          voided_at?: string | null
        }
        Update: {
          amount?: number
          created_at?: string
          id?: string
          invoice_id?: string
          method?: string
          payment_id?: string | null
          recorded_by?: string | null
          reference?: string | null
          void_reason?: string | null
          voided_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "corporate_invoice_payments_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "corporate_invoices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_invoice_payments_payment_id_fkey"
            columns: ["payment_id"]
            isOneToOne: false
            referencedRelation: "payments"
            referencedColumns: ["id"]
          },
        ]
      }
      corporate_invoices: {
        Row: {
          account_id: string
          amount_paid: number
          bill_to: NonNullable<Json>
          branch_id: string
          close_reason: string | null
          created_by: string | null
          due_date: string
          id: string
          issued_at: string
          language: string
          number: string
          paid_at: string | null
          period_end: string
          period_start: string
          reminders: NonNullable<Json>
          restaurant_id: string
          schedule_id: string | null
          status: string
          total: number
          view_token: string
          voided_at: string | null
          written_off_at: string | null
        }
        ComputedFields: never
        Insert: {
          account_id: string
          amount_paid?: number
          bill_to: NonNullable<Json>
          branch_id: string
          close_reason?: string | null
          created_by?: string | null
          due_date: string
          id?: string
          issued_at?: string
          language: string
          number: string
          paid_at?: string | null
          period_end: string
          period_start: string
          reminders?: NonNullable<Json>
          restaurant_id: string
          schedule_id?: string | null
          status?: string
          total: number
          view_token: string
          voided_at?: string | null
          written_off_at?: string | null
        }
        Update: {
          account_id?: string
          amount_paid?: number
          bill_to?: NonNullable<Json>
          branch_id?: string
          close_reason?: string | null
          created_by?: string | null
          due_date?: string
          id?: string
          issued_at?: string
          language?: string
          number?: string
          paid_at?: string | null
          period_end?: string
          period_start?: string
          reminders?: NonNullable<Json>
          restaurant_id?: string
          schedule_id?: string | null
          status?: string
          total?: number
          view_token?: string
          voided_at?: string | null
          written_off_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "corporate_invoices_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "corporate_accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_invoices_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_invoices_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_invoices_schedule_id_fkey"
            columns: ["schedule_id"]
            isOneToOne: false
            referencedRelation: "payment_schedules"
            referencedColumns: ["id"]
          },
        ]
      }
      corporate_members: {
        Row: {
          account_id: string
          created_at: string
          daily_allowance: number | null
          department_id: string
          display_name: string
          email: string
          id: string
          invite_expires_at: string | null
          invite_token_hash: string | null
          invited_by: string | null
          joined_at: string | null
          role: string
          status: string
          updated_at: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          account_id: string
          created_at?: string
          daily_allowance?: number | null
          department_id: string
          display_name: string
          email: string
          id?: string
          invite_expires_at?: string | null
          invite_token_hash?: string | null
          invited_by?: string | null
          joined_at?: string | null
          role?: string
          status?: string
          updated_at?: string
          user_id?: string | null
        }
        Update: {
          account_id?: string
          created_at?: string
          daily_allowance?: number | null
          department_id?: string
          display_name?: string
          email?: string
          id?: string
          invite_expires_at?: string | null
          invite_token_hash?: string | null
          invited_by?: string | null
          joined_at?: string | null
          role?: string
          status?: string
          updated_at?: string
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "corporate_members_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "corporate_accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_members_department_id_fkey"
            columns: ["department_id"]
            isOneToOne: false
            referencedRelation: "corporate_departments"
            referencedColumns: ["id"]
          },
        ]
      }
      corporate_offices: {
        Row: {
          account_id: string
          address: NonNullable<Json>
          branch_id: string
          created_at: string
          drop_point: string | null
          drop_times: NonNullable<Json>
          id: string
          is_active: boolean
          name: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          account_id: string
          address: NonNullable<Json>
          branch_id: string
          created_at?: string
          drop_point?: string | null
          drop_times?: NonNullable<Json>
          id?: string
          is_active?: boolean
          name: string
          updated_at?: string
        }
        Update: {
          account_id?: string
          address?: NonNullable<Json>
          branch_id?: string
          created_at?: string
          drop_point?: string | null
          drop_times?: NonNullable<Json>
          id?: string
          is_active?: boolean
          name?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "corporate_offices_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "corporate_accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "corporate_offices_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      courier_connections: {
        Row: {
          account: string
          created_at: string
          environment: string
          has_webhook: boolean
          id: string
          label: string | null
          last_error: string | null
          last_tested_at: string
          provider: string
          restaurant_id: string
          status: string
          terms_accepted_at: string
          terms_accepted_by: string
          token_expires_at: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          account?: string
          created_at?: string
          environment?: string
          has_webhook?: boolean
          id?: string
          label?: string | null
          last_error?: string | null
          last_tested_at: string
          provider: string
          restaurant_id: string
          status?: string
          terms_accepted_at: string
          terms_accepted_by: string
          token_expires_at?: string | null
          updated_at?: string
        }
        Update: {
          account?: string
          created_at?: string
          environment?: string
          has_webhook?: boolean
          id?: string
          label?: string | null
          last_error?: string | null
          last_tested_at?: string
          provider?: string
          restaurant_id?: string
          status?: string
          terms_accepted_at?: string
          terms_accepted_by?: string
          token_expires_at?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "courier_connections_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      courier_events: {
        Row: {
          event_key: string
          job_id: string | null
          provider: string
          received_at: string
          status: string | null
        }
        ComputedFields: never
        Insert: {
          event_key: string
          job_id?: string | null
          provider: string
          received_at?: string
          status?: string | null
        }
        Update: {
          event_key?: string
          job_id?: string | null
          provider?: string
          received_at?: string
          status?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "courier_events_job_id_fkey"
            columns: ["job_id"]
            isOneToOne: false
            referencedRelation: "courier_jobs"
            referencedColumns: ["id"]
          },
        ]
      }
      courier_jobs: {
        Row: {
          attempt: number
          booked_at: string | null
          branch_id: string
          cancel_fee_cents: number
          cancel_reason: string | null
          cancel_requested_at: string | null
          connection_id: string | null
          courier_name: string | null
          courier_vehicle: string | null
          created_at: string
          customer_fee_cents: number
          delivery_id: string
          dropoff_eta: string | null
          external_id: string | null
          external_ref: string | null
          fee_cents: number | null
          finished_at: string | null
          id: string
          last_error: string | null
          next_poll_at: string | null
          order_id: string
          pickup_eta: string | null
          pickup_ready_at: string
          pod_url: string | null
          provider: string | null
          provider_status: string | null
          quote_id: string | null
          reason: string
          status: string
          tip_cents: number
          tracking_url: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          attempt?: number
          booked_at?: string | null
          branch_id: string
          cancel_fee_cents?: number
          cancel_reason?: string | null
          cancel_requested_at?: string | null
          connection_id?: string | null
          courier_name?: string | null
          courier_vehicle?: string | null
          created_at?: string
          customer_fee_cents: number
          delivery_id: string
          dropoff_eta?: string | null
          external_id?: string | null
          external_ref?: string | null
          fee_cents?: number | null
          finished_at?: string | null
          id?: string
          last_error?: string | null
          next_poll_at?: string | null
          order_id: string
          pickup_eta?: string | null
          pickup_ready_at: string
          pod_url?: string | null
          provider?: string | null
          provider_status?: string | null
          quote_id?: string | null
          reason: string
          status?: string
          tip_cents?: number
          tracking_url?: string | null
          updated_at?: string
        }
        Update: {
          attempt?: number
          booked_at?: string | null
          branch_id?: string
          cancel_fee_cents?: number
          cancel_reason?: string | null
          cancel_requested_at?: string | null
          connection_id?: string | null
          courier_name?: string | null
          courier_vehicle?: string | null
          created_at?: string
          customer_fee_cents?: number
          delivery_id?: string
          dropoff_eta?: string | null
          external_id?: string | null
          external_ref?: string | null
          fee_cents?: number | null
          finished_at?: string | null
          id?: string
          last_error?: string | null
          next_poll_at?: string | null
          order_id?: string
          pickup_eta?: string | null
          pickup_ready_at?: string
          pod_url?: string | null
          provider?: string | null
          provider_status?: string | null
          quote_id?: string | null
          reason?: string
          status?: string
          tip_cents?: number
          tracking_url?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "courier_jobs_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "courier_jobs_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: false
            referencedRelation: "courier_connections"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "courier_jobs_delivery_id_fkey"
            columns: ["delivery_id"]
            isOneToOne: false
            referencedRelation: "deliveries"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "courier_jobs_delivery_id_fkey"
            columns: ["delivery_id"]
            isOneToOne: false
            referencedRelation: "delivery_customer_tracking"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "courier_jobs_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "courier_jobs_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "courier_quotes"
            referencedColumns: ["id"]
          },
        ]
      }
      courier_quotes: {
        Row: {
          branch_id: string
          connection_id: string | null
          created_at: string
          customer_fee_cents: number
          dropoff_key: string
          eta_min: number | null
          expires_at: string
          external_order_id: string | null
          external_quote_id: string | null
          fee_cents: number
          id: string
          pickup_at: string
          provider: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          connection_id?: string | null
          created_at?: string
          customer_fee_cents: number
          dropoff_key: string
          eta_min?: number | null
          expires_at: string
          external_order_id?: string | null
          external_quote_id?: string | null
          fee_cents: number
          id?: string
          pickup_at: string
          provider: string
        }
        Update: {
          branch_id?: string
          connection_id?: string | null
          created_at?: string
          customer_fee_cents?: number
          dropoff_key?: string
          eta_min?: number | null
          expires_at?: string
          external_order_id?: string | null
          external_quote_id?: string | null
          fee_cents?: number
          id?: string
          pickup_at?: string
          provider?: string
        }
        Relationships: [
          {
            foreignKeyName: "courier_quotes_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "courier_quotes_connection_id_fkey"
            columns: ["connection_id"]
            isOneToOne: false
            referencedRelation: "courier_connections"
            referencedColumns: ["id"]
          },
        ]
      }
      customer_addresses: {
        Row: {
          address_line1: string
          address_line2: string | null
          city: string | null
          created_at: string
          customer_id: string
          delivery_notes: string | null
          district: string | null
          geo_location: unknown
          id: string
          is_default: boolean
          label: string | null
          lat: number | null
          lng: number | null
          postal_code: string | null
          province: string | null
          state: string | null
        }
        ComputedFields: never
        Insert: {
          address_line1: string
          address_line2?: string | null
          city?: string | null
          created_at?: string
          customer_id: string
          delivery_notes?: string | null
          district?: string | null
          geo_location?: unknown
          id?: string
          is_default?: boolean
          label?: string | null
          lat?: never
          lng?: never
          postal_code?: string | null
          province?: string | null
          state?: string | null
        }
        Update: {
          address_line1?: string
          address_line2?: string | null
          city?: string | null
          created_at?: string
          customer_id?: string
          delivery_notes?: string | null
          district?: string | null
          geo_location?: unknown
          id?: string
          is_default?: boolean
          label?: string | null
          lat?: never
          lng?: never
          postal_code?: string | null
          province?: string | null
          state?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "customer_addresses_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
        ]
      }
      customer_favorites: {
        Row: {
          branch_id: string
          created_at: string
          menu_item_id: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string
          menu_item_id: string
          user_id: string
        }
        Update: {
          branch_id?: string
          created_at?: string
          menu_item_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "customer_favorites_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "customer_favorites_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "customer_favorites_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "v_low_stock_items"
            referencedColumns: ["id"]
          },
        ]
      }
      customers: {
        Row: {
          birthday: string | null
          branch_id: string
          created_at: string
          email: string | null
          full_name: string | null
          gender: string | null
          id: string
          last_order_at: string | null
          marketing_consent: boolean
          phone: string | null
          preferred_language: string
          restaurant_id: string
          sort_name: string | null
          total_orders: number
          total_spent: number
          updated_at: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          birthday?: string | null
          branch_id: string
          created_at?: string
          email?: string | null
          full_name?: string | null
          gender?: string | null
          id?: string
          last_order_at?: string | null
          marketing_consent?: boolean
          phone?: string | null
          preferred_language?: string
          restaurant_id: string
          sort_name?: never
          total_orders?: number
          total_spent?: number
          updated_at?: string
          user_id?: string | null
        }
        Update: {
          birthday?: string | null
          branch_id?: string
          created_at?: string
          email?: string | null
          full_name?: string | null
          gender?: string | null
          id?: string
          last_order_at?: string | null
          marketing_consent?: boolean
          phone?: string | null
          preferred_language?: string
          restaurant_id?: string
          sort_name?: never
          total_orders?: number
          total_spent?: number
          updated_at?: string
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "customers_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "customers_branch_in_restaurant_fkey"
            columns: ["branch_id", "restaurant_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id", "restaurant_id"]
          },
          {
            foreignKeyName: "customers_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      deliveries: {
        Row: {
          accepted_at: string | null
          arriving_at: string | null
          assigned_at: string | null
          batch_id: string | null
          batch_seq: number | null
          branch_id: string
          courier_fleet: string | null
          courier_job_id: string | null
          courier_name: string | null
          courier_pickup_eta: string | null
          courier_provider: string | null
          courier_quote_id: string | null
          courier_ref: string | null
          courier_tracking_url: string | null
          courier_vehicle: string | null
          created_at: string
          current_eta_min: number | null
          customer_rating: number | null
          customer_review: string | null
          delivered_at: string | null
          delivery_fee: number | null
          delivery_location: unknown
          dispatch_attempts: number
          dispatch_history: NonNullable<Json>
          dispatch_round_started_at: string | null
          dispatch_state: string | null
          distance_km: number | null
          driver_earnings: number | null
          driver_id: string | null
          driver_lat: number | null
          driver_lng: number | null
          driver_location_updated_at: string | null
          dropoff_lat: number | null
          dropoff_lng: number | null
          estimated_duration_min: number | null
          failed_photo_url: string | null
          failed_reason: string | null
          id: string
          net_tip: number | null
          offer_expires_at: string | null
          offered_at: string | null
          order_id: string
          picked_up_at: string | null
          pickup_location: unknown
          pickup_photo_uploaded_at: string | null
          pickup_photo_url: string | null
          pod_photo_url: string | null
          pod_uploaded_at: string | null
          status: Database["public"]["Enums"]["delivery_status"]
          surge_multiplier: number
          tip_visible_total: number | null
        }
        ComputedFields: never
        Insert: {
          accepted_at?: string | null
          arriving_at?: string | null
          assigned_at?: string | null
          batch_id?: string | null
          batch_seq?: number | null
          branch_id: string
          courier_fleet?: string | null
          courier_job_id?: string | null
          courier_name?: string | null
          courier_pickup_eta?: string | null
          courier_provider?: string | null
          courier_quote_id?: string | null
          courier_ref?: string | null
          courier_tracking_url?: string | null
          courier_vehicle?: string | null
          created_at?: string
          current_eta_min?: number | null
          customer_rating?: number | null
          customer_review?: string | null
          delivered_at?: string | null
          delivery_fee?: number | null
          delivery_location?: unknown
          dispatch_attempts?: number
          dispatch_history?: NonNullable<Json>
          dispatch_round_started_at?: string | null
          dispatch_state?: string | null
          distance_km?: number | null
          driver_earnings?: number | null
          driver_id?: string | null
          driver_lat?: number | null
          driver_lng?: number | null
          driver_location_updated_at?: string | null
          dropoff_lat?: number | null
          dropoff_lng?: number | null
          estimated_duration_min?: number | null
          failed_photo_url?: string | null
          failed_reason?: string | null
          id?: string
          net_tip?: number | null
          offer_expires_at?: string | null
          offered_at?: string | null
          order_id: string
          picked_up_at?: string | null
          pickup_location?: unknown
          pickup_photo_uploaded_at?: string | null
          pickup_photo_url?: string | null
          pod_photo_url?: string | null
          pod_uploaded_at?: string | null
          status?: Database["public"]["Enums"]["delivery_status"]
          surge_multiplier?: number
          tip_visible_total?: number | null
        }
        Update: {
          accepted_at?: string | null
          arriving_at?: string | null
          assigned_at?: string | null
          batch_id?: string | null
          batch_seq?: number | null
          branch_id?: string
          courier_fleet?: string | null
          courier_job_id?: string | null
          courier_name?: string | null
          courier_pickup_eta?: string | null
          courier_provider?: string | null
          courier_quote_id?: string | null
          courier_ref?: string | null
          courier_tracking_url?: string | null
          courier_vehicle?: string | null
          created_at?: string
          current_eta_min?: number | null
          customer_rating?: number | null
          customer_review?: string | null
          delivered_at?: string | null
          delivery_fee?: number | null
          delivery_location?: unknown
          dispatch_attempts?: number
          dispatch_history?: NonNullable<Json>
          dispatch_round_started_at?: string | null
          dispatch_state?: string | null
          distance_km?: number | null
          driver_earnings?: number | null
          driver_id?: string | null
          driver_lat?: number | null
          driver_lng?: number | null
          driver_location_updated_at?: string | null
          dropoff_lat?: number | null
          dropoff_lng?: number | null
          estimated_duration_min?: number | null
          failed_photo_url?: string | null
          failed_reason?: string | null
          id?: string
          net_tip?: number | null
          offer_expires_at?: string | null
          offered_at?: string | null
          order_id?: string
          picked_up_at?: string | null
          pickup_location?: unknown
          pickup_photo_uploaded_at?: string | null
          pickup_photo_url?: string | null
          pod_photo_url?: string | null
          pod_uploaded_at?: string | null
          status?: Database["public"]["Enums"]["delivery_status"]
          surge_multiplier?: number
          tip_visible_total?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "deliveries_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "deliveries_courier_job_id_fkey"
            columns: ["courier_job_id"]
            isOneToOne: false
            referencedRelation: "courier_jobs"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "deliveries_courier_quote_id_fkey"
            columns: ["courier_quote_id"]
            isOneToOne: false
            referencedRelation: "courier_quotes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "deliveries_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: false
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "deliveries_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      delivery_assignments: {
        Row: {
          accepted_at: string | null
          branch_id: string
          created_at: string
          delivery_id: string
          dispatch_round_started_at: string | null
          driver_id: string
          earnings: number | null
          end_kind: string | null
          end_reason: string | null
          ended_at: string | null
          id: string
          offered_at: string
          order_id: string
          seq: number
          status: string
        }
        ComputedFields: never
        Insert: {
          accepted_at?: string | null
          branch_id: string
          created_at?: string
          delivery_id: string
          dispatch_round_started_at?: string | null
          driver_id: string
          earnings?: number | null
          end_kind?: string | null
          end_reason?: string | null
          ended_at?: string | null
          id?: string
          offered_at?: string
          order_id: string
          seq: number
          status?: string
        }
        Update: {
          accepted_at?: string | null
          branch_id?: string
          created_at?: string
          delivery_id?: string
          dispatch_round_started_at?: string | null
          driver_id?: string
          earnings?: number | null
          end_kind?: string | null
          end_reason?: string | null
          ended_at?: string | null
          id?: string
          offered_at?: string
          order_id?: string
          seq?: number
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "delivery_assignments_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "delivery_assignments_delivery_id_fkey"
            columns: ["delivery_id"]
            isOneToOne: false
            referencedRelation: "deliveries"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "delivery_assignments_delivery_id_fkey"
            columns: ["delivery_id"]
            isOneToOne: false
            referencedRelation: "delivery_customer_tracking"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "delivery_assignments_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: false
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "delivery_assignments_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      delivery_messages: {
        Row: {
          assignment_id: string | null
          attachment_height: number | null
          attachment_path: string | null
          attachment_width: number | null
          body: string
          created_at: string
          delivery_id: string
          id: string
          read_at: string | null
          sender_role: string
          sender_user_id: string
        }
        ComputedFields: never
        Insert: {
          assignment_id?: string | null
          attachment_height?: number | null
          attachment_path?: string | null
          attachment_width?: number | null
          body: string
          created_at?: string
          delivery_id: string
          id?: string
          read_at?: string | null
          sender_role: string
          sender_user_id?: string
        }
        Update: {
          assignment_id?: string | null
          attachment_height?: number | null
          attachment_path?: string | null
          attachment_width?: number | null
          body?: string
          created_at?: string
          delivery_id?: string
          id?: string
          read_at?: string | null
          sender_role?: string
          sender_user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "delivery_messages_assignment_id_fkey"
            columns: ["assignment_id"]
            isOneToOne: false
            referencedRelation: "delivery_assignments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "delivery_messages_delivery_id_fkey"
            columns: ["delivery_id"]
            isOneToOne: false
            referencedRelation: "deliveries"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "delivery_messages_delivery_id_fkey"
            columns: ["delivery_id"]
            isOneToOne: false
            referencedRelation: "delivery_customer_tracking"
            referencedColumns: ["id"]
          },
        ]
      }
      driver_approvals: {
        Row: {
          applied_at: string
          branch_id: string
          driver_id: string
          id: string
          notes: string | null
          reviewed_at: string | null
          reviewed_by: string | null
          status: Database["public"]["Enums"]["driver_approval_status"]
        }
        ComputedFields: never
        Insert: {
          applied_at?: string
          branch_id: string
          driver_id: string
          id?: string
          notes?: string | null
          reviewed_at?: string | null
          reviewed_by?: string | null
          status?: Database["public"]["Enums"]["driver_approval_status"]
        }
        Update: {
          applied_at?: string
          branch_id?: string
          driver_id?: string
          id?: string
          notes?: string | null
          reviewed_at?: string | null
          reviewed_by?: string | null
          status?: Database["public"]["Enums"]["driver_approval_status"]
        }
        Relationships: [
          {
            foreignKeyName: "driver_approvals_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_approvals_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: false
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
        ]
      }
      driver_branch_availability: {
        Row: {
          branch_id: string
          driver_id: string
          is_online: boolean
          mode: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          driver_id: string
          is_online?: boolean
          mode?: string
          updated_at?: string
        }
        Update: {
          branch_id?: string
          driver_id?: string
          is_online?: boolean
          mode?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "driver_branch_availability_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_branch_availability_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: false
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
        ]
      }
      driver_earnings_ledger: {
        Row: {
          base_pay: number
          branch_id: string
          created_at: string
          delivered_at: string
          delivery_id: string
          distance_pay: number
          driver_id: string
          id: string
          order_id: string
          paid_at: string | null
          paid_by: string | null
          paid_reference: string | null
          payout_period_end: string
          payout_period_start: string
          status: string
          tip_net: number
          total: number | null
          withdrawal_id: string | null
        }
        ComputedFields: never
        Insert: {
          base_pay?: number
          branch_id: string
          created_at?: string
          delivered_at?: string
          delivery_id: string
          distance_pay?: number
          driver_id: string
          id?: string
          order_id: string
          paid_at?: string | null
          paid_by?: string | null
          paid_reference?: string | null
          payout_period_end: string
          payout_period_start: string
          status?: string
          tip_net?: number
          total?: never
          withdrawal_id?: string | null
        }
        Update: {
          base_pay?: number
          branch_id?: string
          created_at?: string
          delivered_at?: string
          delivery_id?: string
          distance_pay?: number
          driver_id?: string
          id?: string
          order_id?: string
          paid_at?: string | null
          paid_by?: string | null
          paid_reference?: string | null
          payout_period_end?: string
          payout_period_start?: string
          status?: string
          tip_net?: number
          total?: never
          withdrawal_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "driver_earnings_ledger_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_earnings_ledger_delivery_id_fkey"
            columns: ["delivery_id"]
            isOneToOne: true
            referencedRelation: "deliveries"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_earnings_ledger_delivery_id_fkey"
            columns: ["delivery_id"]
            isOneToOne: true
            referencedRelation: "delivery_customer_tracking"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_earnings_ledger_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: false
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_earnings_ledger_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_earnings_ledger_withdrawal_id_fkey"
            columns: ["withdrawal_id"]
            isOneToOne: false
            referencedRelation: "driver_withdrawals"
            referencedColumns: ["id"]
          },
        ]
      }
      driver_penalty_events: {
        Row: {
          consumed_at: string | null
          created_at: string
          delivery_id: string | null
          driver_id: string
          id: string
          type: string
        }
        ComputedFields: never
        Insert: {
          consumed_at?: string | null
          created_at?: string
          delivery_id?: string | null
          driver_id: string
          id?: string
          type: string
        }
        Update: {
          consumed_at?: string | null
          created_at?: string
          delivery_id?: string | null
          driver_id?: string
          id?: string
          type?: string
        }
        Relationships: [
          {
            foreignKeyName: "driver_penalty_events_delivery_id_fkey"
            columns: ["delivery_id"]
            isOneToOne: false
            referencedRelation: "deliveries"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_penalty_events_delivery_id_fkey"
            columns: ["delivery_id"]
            isOneToOne: false
            referencedRelation: "delivery_customer_tracking"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_penalty_events_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: false
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
        ]
      }
      driver_schedules: {
        Row: {
          branch_id: string
          created_at: string
          driver_id: string
          end_at: string
          id: string
          notes: string | null
          start_at: string
          status: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string
          driver_id: string
          end_at: string
          id?: string
          notes?: string | null
          start_at: string
          status?: string
        }
        Update: {
          branch_id?: string
          created_at?: string
          driver_id?: string
          end_at?: string
          id?: string
          notes?: string | null
          start_at?: string
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "driver_schedules_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_schedules_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: false
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
        ]
      }
      driver_training: {
        Row: {
          completed_at: string | null
          completed_modules: NonNullable<Json>
          driver_id: string
          quiz_passed: boolean | null
          quiz_score: number | null
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          completed_at?: string | null
          completed_modules?: NonNullable<Json>
          driver_id: string
          quiz_passed?: boolean | null
          quiz_score?: number | null
          updated_at?: string | null
        }
        Update: {
          completed_at?: string | null
          completed_modules?: NonNullable<Json>
          driver_id?: string
          quiz_passed?: boolean | null
          quiz_score?: number | null
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "driver_training_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: true
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
        ]
      }
      driver_withdrawals: {
        Row: {
          account_name: string
          account_number: string
          amount: number
          approved_at: string | null
          approved_by: string | null
          bank_name: string
          branch_id: string
          created_at: string
          driver_id: string
          id: string
          paid_at: string | null
          receipt_number: string | null
          rejection_reason: string | null
          status: string
          transfer_slip_at: string | null
          transfer_slip_path: string | null
        }
        ComputedFields: never
        Insert: {
          account_name: string
          account_number: string
          amount: number
          approved_at?: string | null
          approved_by?: string | null
          bank_name: string
          branch_id: string
          created_at?: string
          driver_id: string
          id?: string
          paid_at?: string | null
          receipt_number?: string | null
          rejection_reason?: string | null
          status?: string
          transfer_slip_at?: string | null
          transfer_slip_path?: string | null
        }
        Update: {
          account_name?: string
          account_number?: string
          amount?: number
          approved_at?: string | null
          approved_by?: string | null
          bank_name?: string
          branch_id?: string
          created_at?: string
          driver_id?: string
          id?: string
          paid_at?: string | null
          receipt_number?: string | null
          rejection_reason?: string | null
          status?: string
          transfer_slip_at?: string | null
          transfer_slip_path?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "driver_withdrawals_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "driver_withdrawals_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: false
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
        ]
      }
      drivers: {
        Row: {
          avatar_url: string | null
          average_rating: number | null
          bank_account_encrypted: string | null
          battery_level: number | null
          cancellation_count: number
          cooldown_until: string | null
          created_at: string
          current_location: unknown
          distance_unit: string | null
          email: string | null
          full_name: string
          id: string
          is_online: boolean
          kyc_status: Database["public"]["Enums"]["driver_kyc_status"]
          kyc_verified_at: string | null
          location_updated_at: string | null
          national_id_encrypted: string | null
          national_id_hash: string | null
          payout_qr_path: string | null
          phone: string
          preferred_language: string | null
          reject_streak: number
          total_deliveries: number
          updated_at: string
          user_id: string | null
          vehicle_brand: string | null
          vehicle_plate: string | null
          vehicle_type: string
        }
        ComputedFields: never
        Insert: {
          avatar_url?: string | null
          average_rating?: number | null
          bank_account_encrypted?: string | null
          battery_level?: number | null
          cancellation_count?: number
          cooldown_until?: string | null
          created_at?: string
          current_location?: unknown
          distance_unit?: string | null
          email?: string | null
          full_name: string
          id?: string
          is_online?: boolean
          kyc_status?: Database["public"]["Enums"]["driver_kyc_status"]
          kyc_verified_at?: string | null
          location_updated_at?: string | null
          national_id_encrypted?: string | null
          national_id_hash?: string | null
          payout_qr_path?: string | null
          phone: string
          preferred_language?: string | null
          reject_streak?: number
          total_deliveries?: number
          updated_at?: string
          user_id?: string | null
          vehicle_brand?: string | null
          vehicle_plate?: string | null
          vehicle_type: string
        }
        Update: {
          avatar_url?: string | null
          average_rating?: number | null
          bank_account_encrypted?: string | null
          battery_level?: number | null
          cancellation_count?: number
          cooldown_until?: string | null
          created_at?: string
          current_location?: unknown
          distance_unit?: string | null
          email?: string | null
          full_name?: string
          id?: string
          is_online?: boolean
          kyc_status?: Database["public"]["Enums"]["driver_kyc_status"]
          kyc_verified_at?: string | null
          location_updated_at?: string | null
          national_id_encrypted?: string | null
          national_id_hash?: string | null
          payout_qr_path?: string | null
          phone?: string
          preferred_language?: string | null
          reject_streak?: number
          total_deliveries?: number
          updated_at?: string
          user_id?: string | null
          vehicle_brand?: string | null
          vehicle_plate?: string | null
          vehicle_type?: string
        }
        Relationships: []
      }
      food_safety_logs: {
        Row: {
          branch_id: string
          created_at: string | null
          id: string
          log_type: string
          logged_by: string | null
          notes: string | null
          pass: boolean | null
          reading: number | null
          station: string | null
          unit: string | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string | null
          id?: string
          log_type: string
          logged_by?: string | null
          notes?: string | null
          pass?: boolean | null
          reading?: number | null
          station?: string | null
          unit?: string | null
        }
        Update: {
          branch_id?: string
          created_at?: string | null
          id?: string
          log_type?: string
          logged_by?: string | null
          notes?: string | null
          pass?: boolean | null
          reading?: number | null
          station?: string | null
          unit?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "food_safety_logs_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      franchise_groups: {
        Row: {
          created_at: string
          id: string
          name: string
          owner_user_id: string
          slug: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          name: string
          owner_user_id: string
          slug: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          name?: string
          owner_user_id?: string
          slug?: string
          updated_at?: string
        }
        Relationships: []
      }
      franchise_menu_locks: {
        Row: {
          created_at: string
          group_id: string
          item_signature: string
          locked_fields: string[]
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          group_id: string
          item_signature: string
          locked_fields?: string[]
        }
        Update: {
          created_at?: string
          group_id?: string
          item_signature?: string
          locked_fields?: string[]
        }
        Relationships: [
          {
            foreignKeyName: "franchise_menu_locks_group_id_fkey"
            columns: ["group_id"]
            isOneToOne: false
            referencedRelation: "franchise_groups"
            referencedColumns: ["id"]
          },
        ]
      }
      gift_card_redemptions: {
        Row: {
          amount: number
          created_at: string | null
          gift_card_id: string
          id: string
          order_id: string | null
          redeemed_by: string | null
          returned_at: string | null
        }
        ComputedFields: never
        Insert: {
          amount: number
          created_at?: string | null
          gift_card_id: string
          id?: string
          order_id?: string | null
          redeemed_by?: string | null
          returned_at?: string | null
        }
        Update: {
          amount?: number
          created_at?: string | null
          gift_card_id?: string
          id?: string
          order_id?: string | null
          redeemed_by?: string | null
          returned_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "gift_card_redemptions_gift_card_id_fkey"
            columns: ["gift_card_id"]
            isOneToOne: false
            referencedRelation: "gift_cards"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "gift_card_redemptions_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      gift_cards: {
        Row: {
          balance: number
          branch_id: string | null
          code: string
          created_at: string | null
          currency: string
          expires_at: string | null
          id: string
          initial_amount: number
          message: string | null
          purchased_by: string | null
          recipient_email: string | null
          recipient_name: string | null
          restaurant_id: string | null
          status: string
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          balance: number
          branch_id?: string | null
          code: string
          created_at?: string | null
          currency?: string
          expires_at?: string | null
          id?: string
          initial_amount: number
          message?: string | null
          purchased_by?: string | null
          recipient_email?: string | null
          recipient_name?: string | null
          restaurant_id?: string | null
          status?: string
          updated_at?: string | null
        }
        Update: {
          balance?: number
          branch_id?: string | null
          code?: string
          created_at?: string | null
          currency?: string
          expires_at?: string | null
          id?: string
          initial_amount?: number
          message?: string | null
          purchased_by?: string | null
          recipient_email?: string | null
          recipient_name?: string | null
          restaurant_id?: string | null
          status?: string
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "gift_cards_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "gift_cards_branch_in_restaurant_fkey"
            columns: ["branch_id", "restaurant_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id", "restaurant_id"]
          },
          {
            foreignKeyName: "gift_cards_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      group_order_lines: {
        Row: {
          combo_id: string | null
          created_at: string
          group_order_id: string
          id: string
          item_name: string
          line_total: number
          menu_item_id: string | null
          modifier_selections: NonNullable<Json>
          modifiers: NonNullable<Json>
          notes: string | null
          participant_id: string
          position: number
          quantity: number
          round_id: string
          unit_price: number
        }
        ComputedFields: never
        Insert: {
          combo_id?: string | null
          created_at?: string
          group_order_id: string
          id?: string
          item_name: string
          line_total: number
          menu_item_id?: string | null
          modifier_selections?: NonNullable<Json>
          modifiers?: NonNullable<Json>
          notes?: string | null
          participant_id: string
          position?: number
          quantity: number
          round_id: string
          unit_price: number
        }
        Update: {
          combo_id?: string | null
          created_at?: string
          group_order_id?: string
          id?: string
          item_name?: string
          line_total?: number
          menu_item_id?: string | null
          modifier_selections?: NonNullable<Json>
          modifiers?: NonNullable<Json>
          notes?: string | null
          participant_id?: string
          position?: number
          quantity?: number
          round_id?: string
          unit_price?: number
        }
        Relationships: [
          {
            foreignKeyName: "group_order_lines_combo_id_fkey"
            columns: ["combo_id"]
            isOneToOne: false
            referencedRelation: "combo_sets"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_order_lines_combo_id_fkey"
            columns: ["combo_id"]
            isOneToOne: false
            referencedRelation: "v_active_combos"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_order_lines_group_order_id_fkey"
            columns: ["group_order_id"]
            isOneToOne: false
            referencedRelation: "group_orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_order_lines_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_order_lines_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "v_low_stock_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_order_lines_participant_id_fkey"
            columns: ["participant_id"]
            isOneToOne: false
            referencedRelation: "group_participants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_order_lines_round_id_fkey"
            columns: ["round_id"]
            isOneToOne: false
            referencedRelation: "group_order_rounds"
            referencedColumns: ["id"]
          },
        ]
      }
      group_order_rounds: {
        Row: {
          allowed_category_ids: string[] | null
          allowed_combo_ids: string[] | null
          allowed_item_ids: string[] | null
          cancel_reason: string | null
          created_at: string
          cutoff_at: string
          group_order_id: string
          id: string
          locked_at: string | null
          name: string | null
          position: number
          reminder_sent_at: string | null
          service_at: string
          status: string
          submit_error: string | null
          submitted_at: string | null
          submitting_at: string | null
        }
        ComputedFields: never
        Insert: {
          allowed_category_ids?: string[] | null
          allowed_combo_ids?: string[] | null
          allowed_item_ids?: string[] | null
          cancel_reason?: string | null
          created_at?: string
          cutoff_at: string
          group_order_id: string
          id?: string
          locked_at?: string | null
          name?: string | null
          position?: number
          reminder_sent_at?: string | null
          service_at: string
          status?: string
          submit_error?: string | null
          submitted_at?: string | null
          submitting_at?: string | null
        }
        Update: {
          allowed_category_ids?: string[] | null
          allowed_combo_ids?: string[] | null
          allowed_item_ids?: string[] | null
          cancel_reason?: string | null
          created_at?: string
          cutoff_at?: string
          group_order_id?: string
          id?: string
          locked_at?: string | null
          name?: string | null
          position?: number
          reminder_sent_at?: string | null
          service_at?: string
          status?: string
          submit_error?: string | null
          submitted_at?: string | null
          submitting_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "group_order_rounds_group_order_id_fkey"
            columns: ["group_order_id"]
            isOneToOne: false
            referencedRelation: "group_orders"
            referencedColumns: ["id"]
          },
        ]
      }
      group_orders: {
        Row: {
          branch_id: string
          budget_per_person: number | null
          budget_total: number | null
          cancelled_at: string | null
          channel: string
          contact_phone: string
          corporate_account_id: string | null
          corporate_department_id: string | null
          created_at: string
          host_covers_shared: boolean
          id: string
          kind: string
          notes: string | null
          organizer_customer_id: string | null
          organizer_name: string
          organizer_user_id: string
          pay_mode: string
          pickup_participant_id: string | null
          pickup_person_name: string
          saved_address_id: string | null
          share_token: string
          tip_percent: number
          title: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          budget_per_person?: number | null
          budget_total?: number | null
          cancelled_at?: string | null
          channel: string
          contact_phone: string
          corporate_account_id?: string | null
          corporate_department_id?: string | null
          created_at?: string
          host_covers_shared?: boolean
          id?: string
          kind?: string
          notes?: string | null
          organizer_customer_id?: string | null
          organizer_name: string
          organizer_user_id: string
          pay_mode?: string
          pickup_participant_id?: string | null
          pickup_person_name: string
          saved_address_id?: string | null
          share_token: string
          tip_percent?: number
          title: string
          updated_at?: string
        }
        Update: {
          branch_id?: string
          budget_per_person?: number | null
          budget_total?: number | null
          cancelled_at?: string | null
          channel?: string
          contact_phone?: string
          corporate_account_id?: string | null
          corporate_department_id?: string | null
          created_at?: string
          host_covers_shared?: boolean
          id?: string
          kind?: string
          notes?: string | null
          organizer_customer_id?: string | null
          organizer_name?: string
          organizer_user_id?: string
          pay_mode?: string
          pickup_participant_id?: string | null
          pickup_person_name?: string
          saved_address_id?: string | null
          share_token?: string
          tip_percent?: number
          title?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "group_orders_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_orders_corporate_account_id_fkey"
            columns: ["corporate_account_id"]
            isOneToOne: false
            referencedRelation: "corporate_accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_orders_corporate_department_id_fkey"
            columns: ["corporate_department_id"]
            isOneToOne: false
            referencedRelation: "corporate_departments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_orders_organizer_customer_id_fkey"
            columns: ["organizer_customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_orders_pickup_participant_fk"
            columns: ["pickup_participant_id"]
            isOneToOne: false
            referencedRelation: "group_participants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "group_orders_saved_address_id_fkey"
            columns: ["saved_address_id"]
            isOneToOne: false
            referencedRelation: "customer_addresses"
            referencedColumns: ["id"]
          },
        ]
      }
      group_participants: {
        Row: {
          added_by_organizer: boolean
          confirmed_at: string | null
          created_at: string
          display_name: string
          drop_point: string | null
          email: string | null
          group_order_id: string
          id: string
          is_organizer: boolean
          language: string
          paid_at: string | null
          paid_via: string | null
          status: string
          token_hash: string | null
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          added_by_organizer?: boolean
          confirmed_at?: string | null
          created_at?: string
          display_name: string
          drop_point?: string | null
          email?: string | null
          group_order_id: string
          id?: string
          is_organizer?: boolean
          language?: string
          paid_at?: string | null
          paid_via?: string | null
          status?: string
          token_hash?: string | null
          user_id?: string | null
        }
        Update: {
          added_by_organizer?: boolean
          confirmed_at?: string | null
          created_at?: string
          display_name?: string
          drop_point?: string | null
          email?: string | null
          group_order_id?: string
          id?: string
          is_organizer?: boolean
          language?: string
          paid_at?: string | null
          paid_via?: string | null
          status?: string
          token_hash?: string | null
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "group_participants_group_order_id_fkey"
            columns: ["group_order_id"]
            isOneToOne: false
            referencedRelation: "group_orders"
            referencedColumns: ["id"]
          },
        ]
      }
      happy_hours: {
        Row: {
          applies_to_category_ids: string[]
          applies_to_item_ids: string[]
          branch_id: string
          created_at: string | null
          days_of_week: number[]
          discount_type: string
          discount_value: number
          display_order: number
          end_time: string
          id: string
          is_active: boolean
          name: string
          start_time: string
        }
        ComputedFields: never
        Insert: {
          applies_to_category_ids?: string[]
          applies_to_item_ids?: string[]
          branch_id: string
          created_at?: string | null
          days_of_week?: number[]
          discount_type: string
          discount_value: number
          display_order?: number
          end_time: string
          id?: string
          is_active?: boolean
          name: string
          start_time: string
        }
        Update: {
          applies_to_category_ids?: string[]
          applies_to_item_ids?: string[]
          branch_id?: string
          created_at?: string | null
          days_of_week?: number[]
          discount_type?: string
          discount_value?: number
          display_order?: number
          end_time?: string
          id?: string
          is_active?: boolean
          name?: string
          start_time?: string
        }
        Relationships: [
          {
            foreignKeyName: "happy_hours_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      insight_actions: {
        Row: {
          baseline: number | null
          branch_id: string
          created_at: string
          done_at: string | null
          done_by: string | null
          draft_ref: Json | null
          id: string
          kind: string
          metric: string
          outcome: Json | null
          params: NonNullable<Json>
          position: number
          report_id: string
          status: string
          text: NonNullable<Json>
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          baseline?: number | null
          branch_id: string
          created_at?: string
          done_at?: string | null
          done_by?: string | null
          draft_ref?: Json | null
          id?: string
          kind: string
          metric: string
          outcome?: Json | null
          params?: NonNullable<Json>
          position: number
          report_id: string
          status?: string
          text?: NonNullable<Json>
          updated_at?: string
        }
        Update: {
          baseline?: number | null
          branch_id?: string
          created_at?: string
          done_at?: string | null
          done_by?: string | null
          draft_ref?: Json | null
          id?: string
          kind?: string
          metric?: string
          outcome?: Json | null
          params?: NonNullable<Json>
          position?: number
          report_id?: string
          status?: string
          text?: NonNullable<Json>
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "insight_actions_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "insight_actions_report_id_fkey"
            columns: ["report_id"]
            isOneToOne: false
            referencedRelation: "insight_reports"
            referencedColumns: ["id"]
          },
        ]
      }
      insight_mutes: {
        Row: {
          created_at: string
          restaurant_id: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          restaurant_id: string
          user_id: string
        }
        Update: {
          created_at?: string
          restaurant_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "insight_mutes_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      insight_reports: {
        Row: {
          ai: Json | null
          ai_mode: string | null
          attempts: number
          branch_id: string
          cost_usd: number | null
          created_at: string
          id: string
          last_error: string | null
          metrics: Json | null
          model: string | null
          numbers_reason: string | null
          outcomes: NonNullable<Json>
          period_end: string
          period_kind: string
          period_start: string
          regen_count: number
          regenerating: boolean
          sent_at: string | null
          status: string
          tokens_in: number | null
          tokens_out: number | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          ai?: Json | null
          ai_mode?: string | null
          attempts?: number
          branch_id: string
          cost_usd?: number | null
          created_at?: string
          id?: string
          last_error?: string | null
          metrics?: Json | null
          model?: string | null
          numbers_reason?: string | null
          outcomes?: NonNullable<Json>
          period_end: string
          period_kind: string
          period_start: string
          regen_count?: number
          regenerating?: boolean
          sent_at?: string | null
          status?: string
          tokens_in?: number | null
          tokens_out?: number | null
          updated_at?: string
        }
        Update: {
          ai?: Json | null
          ai_mode?: string | null
          attempts?: number
          branch_id?: string
          cost_usd?: number | null
          created_at?: string
          id?: string
          last_error?: string | null
          metrics?: Json | null
          model?: string | null
          numbers_reason?: string | null
          outcomes?: NonNullable<Json>
          period_end?: string
          period_kind?: string
          period_start?: string
          regen_count?: number
          regenerating?: boolean
          sent_at?: string | null
          status?: string
          tokens_in?: number | null
          tokens_out?: number | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "insight_reports_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      insight_usage: {
        Row: {
          ai_calls: number
          branch_id: string
          cost_usd: number
          month: string
          regens: number
        }
        ComputedFields: never
        Insert: {
          ai_calls?: number
          branch_id: string
          cost_usd?: number
          month: string
          regens?: number
        }
        Update: {
          ai_calls?: number
          branch_id?: string
          cost_usd?: number
          month?: string
          regens?: number
        }
        Relationships: [
          {
            foreignKeyName: "insight_usage_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      integrations: {
        Row: {
          branch_id: string
          config: NonNullable<Json>
          created_at: string | null
          id: string
          is_active: boolean
          last_error: string | null
          last_synced_at: string | null
          provider: string
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          config?: NonNullable<Json>
          created_at?: string | null
          id?: string
          is_active?: boolean
          last_error?: string | null
          last_synced_at?: string | null
          provider: string
          updated_at?: string | null
        }
        Update: {
          branch_id?: string
          config?: NonNullable<Json>
          created_at?: string | null
          id?: string
          is_active?: boolean
          last_error?: string | null
          last_synced_at?: string | null
          provider?: string
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "integrations_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      invoices: {
        Row: {
          amount: number
          created_at: string
          due_date: string
          id: string
          invoice_number: string
          line_items: NonNullable<Json>
          paid_at: string | null
          pdf_url: string | null
          restaurant_id: string
          status: string
          subscription_id: string
          tax: number
          total: number
        }
        ComputedFields: never
        Insert: {
          amount: number
          created_at?: string
          due_date: string
          id?: string
          invoice_number: string
          line_items: NonNullable<Json>
          paid_at?: string | null
          pdf_url?: string | null
          restaurant_id: string
          status: string
          subscription_id: string
          tax?: number
          total: number
        }
        Update: {
          amount?: number
          created_at?: string
          due_date?: string
          id?: string
          invoice_number?: string
          line_items?: NonNullable<Json>
          paid_at?: string | null
          pdf_url?: string | null
          restaurant_id?: string
          status?: string
          subscription_id?: string
          tax?: number
          total?: number
        }
        Relationships: [
          {
            foreignKeyName: "invoices_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_subscription_id_fkey"
            columns: ["subscription_id"]
            isOneToOne: false
            referencedRelation: "subscriptions"
            referencedColumns: ["id"]
          },
        ]
      }
      kitchen_stations: {
        Row: {
          branch_id: string
          created_at: string
          display_order: number
          id: string
          key: string
          name: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string
          display_order?: number
          id?: string
          key?: string
          name?: string | null
          updated_at?: string
        }
        Update: {
          branch_id?: string
          created_at?: string
          display_order?: number
          id?: string
          key?: string
          name?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "kitchen_stations_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      link_click_daily: {
        Row: {
          clicks: number
          day: string
          link_id: string
          unique_visitors: number
        }
        ComputedFields: never
        Insert: {
          clicks?: number
          day: string
          link_id: string
          unique_visitors?: number
        }
        Update: {
          clicks?: number
          day?: string
          link_id?: string
          unique_visitors?: number
        }
        Relationships: [
          {
            foreignKeyName: "link_click_daily_link_id_fkey"
            columns: ["link_id"]
            isOneToOne: false
            referencedRelation: "marketing_links"
            referencedColumns: ["id"]
          },
        ]
      }
      link_clicks: {
        Row: {
          clicked_at: string
          confirmed_at: string | null
          id: string
          link_id: string
          visitor_hash: string
        }
        ComputedFields: never
        Insert: {
          clicked_at?: string
          confirmed_at?: string | null
          id?: string
          link_id: string
          visitor_hash: string
        }
        Update: {
          clicked_at?: string
          confirmed_at?: string | null
          id?: string
          link_id?: string
          visitor_hash?: string
        }
        Relationships: [
          {
            foreignKeyName: "link_clicks_link_id_fkey"
            columns: ["link_id"]
            isOneToOne: false
            referencedRelation: "marketing_links"
            referencedColumns: ["id"]
          },
        ]
      }
      loyalty_points: {
        Row: {
          branch_id: string
          customer_id: string
          id: string
          lifetime_earned: number
          lifetime_spent: number
          points_balance: number
          restaurant_id: string
          tier: Database["public"]["Enums"]["loyalty_tier"]
          tier_expires_at: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          customer_id: string
          id?: string
          lifetime_earned?: number
          lifetime_spent?: number
          points_balance?: number
          restaurant_id: string
          tier?: Database["public"]["Enums"]["loyalty_tier"]
          tier_expires_at?: string | null
          updated_at?: string
        }
        Update: {
          branch_id?: string
          customer_id?: string
          id?: string
          lifetime_earned?: number
          lifetime_spent?: number
          points_balance?: number
          restaurant_id?: string
          tier?: Database["public"]["Enums"]["loyalty_tier"]
          tier_expires_at?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "loyalty_points_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "loyalty_points_branch_in_restaurant_fkey"
            columns: ["branch_id", "restaurant_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id", "restaurant_id"]
          },
          {
            foreignKeyName: "loyalty_points_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "loyalty_points_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      loyalty_rewards: {
        Row: {
          branch_id: string
          created_at: string
          description: string | null
          id: string
          is_active: boolean
          kind: string
          max_discount: number | null
          menu_item_id: string | null
          min_subtotal: number
          name: string
          points_cost: number
          restaurant_id: string
          sort_order: number
          updated_at: string
          value: number
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          kind: string
          max_discount?: number | null
          menu_item_id?: string | null
          min_subtotal?: number
          name: string
          points_cost: number
          restaurant_id: string
          sort_order?: number
          updated_at?: string
          value?: number
        }
        Update: {
          branch_id?: string
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          kind?: string
          max_discount?: number | null
          menu_item_id?: string | null
          min_subtotal?: number
          name?: string
          points_cost?: number
          restaurant_id?: string
          sort_order?: number
          updated_at?: string
          value?: number
        }
        Relationships: [
          {
            foreignKeyName: "loyalty_rewards_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "loyalty_rewards_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "loyalty_rewards_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "v_low_stock_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "loyalty_rewards_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      loyalty_transactions: {
        Row: {
          balance_after: number
          branch_id: string
          created_at: string
          customer_id: string
          description: string | null
          expires_at: string | null
          id: string
          points: number
          reference_id: string | null
          reference_type: string | null
          restaurant_id: string
          type: string
        }
        ComputedFields: never
        Insert: {
          balance_after: number
          branch_id: string
          created_at?: string
          customer_id: string
          description?: string | null
          expires_at?: string | null
          id?: string
          points: number
          reference_id?: string | null
          reference_type?: string | null
          restaurant_id: string
          type: string
        }
        Update: {
          balance_after?: number
          branch_id?: string
          created_at?: string
          customer_id?: string
          description?: string | null
          expires_at?: string | null
          id?: string
          points?: number
          reference_id?: string | null
          reference_type?: string | null
          restaurant_id?: string
          type?: string
        }
        Relationships: [
          {
            foreignKeyName: "loyalty_transactions_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "loyalty_transactions_branch_in_restaurant_fkey"
            columns: ["branch_id", "restaurant_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id", "restaurant_id"]
          },
          {
            foreignKeyName: "loyalty_transactions_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "loyalty_transactions_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      marketing_links: {
        Row: {
          archived_at: string | null
          branch_id: string
          channel: string
          code: string
          created_at: string
          created_by: string | null
          id: string
          label: string
        }
        ComputedFields: never
        Insert: {
          archived_at?: string | null
          branch_id: string
          channel: string
          code?: string
          created_at?: string
          created_by?: string | null
          id?: string
          label: string
        }
        Update: {
          archived_at?: string | null
          branch_id?: string
          channel?: string
          code?: string
          created_at?: string
          created_by?: string | null
          id?: string
          label?: string
        }
        Relationships: [
          {
            foreignKeyName: "marketing_links_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      meal_credit_ledger: {
        Row: {
          amount: number
          branch_id: string
          created_at: string
          created_by: string | null
          customer_id: string
          day_id: string | null
          expires_at: string | null
          id: string
          kind: string
          lot_id: string | null
          note: string | null
          order_id: string | null
          payment_id: string | null
          subscription_id: string | null
        }
        ComputedFields: never
        Insert: {
          amount: number
          branch_id: string
          created_at?: string
          created_by?: string | null
          customer_id: string
          day_id?: string | null
          expires_at?: string | null
          id?: string
          kind: string
          lot_id?: string | null
          note?: string | null
          order_id?: string | null
          payment_id?: string | null
          subscription_id?: string | null
        }
        Update: {
          amount?: number
          branch_id?: string
          created_at?: string
          created_by?: string | null
          customer_id?: string
          day_id?: string | null
          expires_at?: string | null
          id?: string
          kind?: string
          lot_id?: string | null
          note?: string | null
          order_id?: string | null
          payment_id?: string | null
          subscription_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "meal_credit_ledger_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_credit_ledger_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_credit_ledger_day_id_fkey"
            columns: ["day_id"]
            isOneToOne: false
            referencedRelation: "meal_plan_days"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_credit_ledger_lot_id_fkey"
            columns: ["lot_id"]
            isOneToOne: false
            referencedRelation: "meal_credit_ledger"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_credit_ledger_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_credit_ledger_payment_id_fkey"
            columns: ["payment_id"]
            isOneToOne: false
            referencedRelation: "payments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_credit_ledger_subscription_id_fkey"
            columns: ["subscription_id"]
            isOneToOne: false
            referencedRelation: "meal_plan_subscriptions"
            referencedColumns: ["id"]
          },
        ]
      }
      meal_plan_days: {
        Row: {
          branch_id: string
          changed_at: string | null
          created_at: string
          deadline_at: string
          error: string | null
          food_amount: number
          id: string
          items: NonNullable<Json>
          member_id: string
          order_id: string | null
          payment_id: string | null
          service_at: string
          service_date: string
          status: string
          subscription_id: string
          tax_amount: number
          term_no: number
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          changed_at?: string | null
          created_at?: string
          deadline_at: string
          error?: string | null
          food_amount: number
          id?: string
          items: NonNullable<Json>
          member_id: string
          order_id?: string | null
          payment_id?: string | null
          service_at: string
          service_date: string
          status?: string
          subscription_id: string
          tax_amount: number
          term_no: number
        }
        Update: {
          branch_id?: string
          changed_at?: string | null
          created_at?: string
          deadline_at?: string
          error?: string | null
          food_amount?: number
          id?: string
          items?: NonNullable<Json>
          member_id?: string
          order_id?: string | null
          payment_id?: string | null
          service_at?: string
          service_date?: string
          status?: string
          subscription_id?: string
          tax_amount?: number
          term_no?: number
        }
        Relationships: [
          {
            foreignKeyName: "meal_plan_days_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_plan_days_member_id_fkey"
            columns: ["member_id"]
            isOneToOne: false
            referencedRelation: "meal_plan_members"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_plan_days_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_plan_days_payment_id_fkey"
            columns: ["payment_id"]
            isOneToOne: false
            referencedRelation: "payments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_plan_days_subscription_id_fkey"
            columns: ["subscription_id"]
            isOneToOne: false
            referencedRelation: "meal_plan_subscriptions"
            referencedColumns: ["id"]
          },
        ]
      }
      meal_plan_members: {
        Row: {
          id: string
          name: string
          note: string | null
          position: number
          subscription_id: string
        }
        ComputedFields: never
        Insert: {
          id?: string
          name: string
          note?: string | null
          position: number
          subscription_id: string
        }
        Update: {
          id?: string
          name?: string
          note?: string | null
          position?: number
          subscription_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "meal_plan_members_subscription_id_fkey"
            columns: ["subscription_id"]
            isOneToOne: false
            referencedRelation: "meal_plan_subscriptions"
            referencedColumns: ["id"]
          },
        ]
      }
      meal_plan_subscriptions: {
        Row: {
          auto_renew: boolean
          auto_renew_consent_at: string | null
          auto_renew_consent_version: string | null
          branch_id: string
          cancelled_at: string | null
          created_at: string
          customer_id: string
          delivery_address: Json | null
          delivery_fee_per_day: number
          dropoff_lat: number | null
          dropoff_lng: number | null
          id: string
          next_term_start: string | null
          paused_at: string | null
          plan_id: string
          plan_snapshot: NonNullable<Json>
          renewal_reminded_at: string | null
          status: string
          term_amounts: NonNullable<Json>
          term_end: string | null
          term_no: number
          term_start: string | null
          updated_at: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          auto_renew?: boolean
          auto_renew_consent_at?: string | null
          auto_renew_consent_version?: string | null
          branch_id: string
          cancelled_at?: string | null
          created_at?: string
          customer_id: string
          delivery_address?: Json | null
          delivery_fee_per_day?: number
          dropoff_lat?: number | null
          dropoff_lng?: number | null
          id?: string
          next_term_start?: string | null
          paused_at?: string | null
          plan_id: string
          plan_snapshot: NonNullable<Json>
          renewal_reminded_at?: string | null
          status?: string
          term_amounts: NonNullable<Json>
          term_end?: string | null
          term_no?: number
          term_start?: string | null
          updated_at?: string
          user_id?: string | null
        }
        Update: {
          auto_renew?: boolean
          auto_renew_consent_at?: string | null
          auto_renew_consent_version?: string | null
          branch_id?: string
          cancelled_at?: string | null
          created_at?: string
          customer_id?: string
          delivery_address?: Json | null
          delivery_fee_per_day?: number
          dropoff_lat?: number | null
          dropoff_lng?: number | null
          id?: string
          next_term_start?: string | null
          paused_at?: string | null
          plan_id?: string
          plan_snapshot?: NonNullable<Json>
          renewal_reminded_at?: string | null
          status?: string
          term_amounts?: NonNullable<Json>
          term_end?: string | null
          term_no?: number
          term_start?: string | null
          updated_at?: string
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "meal_plan_subscriptions_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_plan_subscriptions_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "meal_plan_subscriptions_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "meal_plans"
            referencedColumns: ["id"]
          },
        ]
      }
      meal_plans: {
        Row: {
          allow_card_refund: boolean
          allowed_item_ids: string[]
          auto_renew_allowed: boolean
          bonus_days: number | null
          branch_id: string
          channel: string | null
          created_at: string
          days_per_cycle: number | null
          deadline_hours: number
          deadline_mode: string
          deadline_time: string
          default_menu: NonNullable<Json>
          delivery_fee_mode: string
          description: string | null
          description_translations: NonNullable<Json>
          id: string
          image_url: string | null
          is_active: boolean
          kind: string
          max_members: number
          meal_price: number | null
          name: string
          name_translations: NonNullable<Json>
          pack_credit: number | null
          pack_price: number | null
          picks_per_meal: number
          service_time: string | null
          term_cycles: number
          updated_at: string
          weekdays: number[] | null
        }
        ComputedFields: never
        Insert: {
          allow_card_refund?: boolean
          allowed_item_ids?: string[]
          auto_renew_allowed?: boolean
          bonus_days?: number | null
          branch_id: string
          channel?: string | null
          created_at?: string
          days_per_cycle?: number | null
          deadline_hours?: number
          deadline_mode?: string
          deadline_time?: string
          default_menu?: NonNullable<Json>
          delivery_fee_mode?: string
          description?: string | null
          description_translations?: NonNullable<Json>
          id?: string
          image_url?: string | null
          is_active?: boolean
          kind: string
          max_members?: number
          meal_price?: number | null
          name: string
          name_translations?: NonNullable<Json>
          pack_credit?: number | null
          pack_price?: number | null
          picks_per_meal?: number
          service_time?: string | null
          term_cycles?: number
          updated_at?: string
          weekdays?: number[] | null
        }
        Update: {
          allow_card_refund?: boolean
          allowed_item_ids?: string[]
          auto_renew_allowed?: boolean
          bonus_days?: number | null
          branch_id?: string
          channel?: string | null
          created_at?: string
          days_per_cycle?: number | null
          deadline_hours?: number
          deadline_mode?: string
          deadline_time?: string
          default_menu?: NonNullable<Json>
          delivery_fee_mode?: string
          description?: string | null
          description_translations?: NonNullable<Json>
          id?: string
          image_url?: string | null
          is_active?: boolean
          kind?: string
          max_members?: number
          meal_price?: number | null
          name?: string
          name_translations?: NonNullable<Json>
          pack_credit?: number | null
          pack_price?: number | null
          picks_per_meal?: number
          service_time?: string | null
          term_cycles?: number
          updated_at?: string
          weekdays?: number[] | null
        }
        Relationships: [
          {
            foreignKeyName: "meal_plans_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      menu_categories: {
        Row: {
          available_hours: Json | null
          branch_id: string
          created_at: string
          description: string | null
          display_order: number
          icon_emoji: string | null
          id: string
          import_job_id: string | null
          is_active: boolean
          menu_scope: string
          name: string
          name_translations: NonNullable<Json>
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          available_hours?: Json | null
          branch_id: string
          created_at?: string
          description?: string | null
          display_order?: number
          icon_emoji?: string | null
          id?: string
          import_job_id?: string | null
          is_active?: boolean
          menu_scope?: string
          name: string
          name_translations?: NonNullable<Json>
          updated_at?: string
        }
        Update: {
          available_hours?: Json | null
          branch_id?: string
          created_at?: string
          description?: string | null
          display_order?: number
          icon_emoji?: string | null
          id?: string
          import_job_id?: string | null
          is_active?: boolean
          menu_scope?: string
          name?: string
          name_translations?: NonNullable<Json>
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "menu_categories_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "menu_categories_import_job_id_fkey"
            columns: ["import_job_id"]
            isOneToOne: false
            referencedRelation: "menu_import_jobs"
            referencedColumns: ["id"]
          },
        ]
      }
      menu_import_jobs: {
        Row: {
          branch_id: string
          committed_at: string | null
          created_at: string
          created_by: string
          files_purged_at: string | null
          id: string
          source_kind: string
          status: string
          summary: Json | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          committed_at?: string | null
          created_at?: string
          created_by: string
          files_purged_at?: string | null
          id: string
          source_kind: string
          status?: string
          summary?: Json | null
        }
        Update: {
          branch_id?: string
          committed_at?: string | null
          created_at?: string
          created_by?: string
          files_purged_at?: string | null
          id?: string
          source_kind?: string
          status?: string
          summary?: Json | null
        }
        Relationships: [
          {
            foreignKeyName: "menu_import_jobs_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      menu_import_units: {
        Row: {
          attempts: number
          cost_usd: number | null
          error: string | null
          idx: number
          input_tokens: number | null
          job_id: string
          model: string | null
          output_tokens: number | null
          result: Json | null
          source: NonNullable<Json>
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          cost_usd?: number | null
          error?: string | null
          idx: number
          input_tokens?: number | null
          job_id: string
          model?: string | null
          output_tokens?: number | null
          result?: Json | null
          source: NonNullable<Json>
          status?: string
          updated_at?: string
        }
        Update: {
          attempts?: number
          cost_usd?: number | null
          error?: string | null
          idx?: number
          input_tokens?: number | null
          job_id?: string
          model?: string | null
          output_tokens?: number | null
          result?: Json | null
          source?: NonNullable<Json>
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "menu_import_units_job_id_fkey"
            columns: ["job_id"]
            isOneToOne: false
            referencedRelation: "menu_import_jobs"
            referencedColumns: ["id"]
          },
        ]
      }
      menu_item_modifiers: {
        Row: {
          display_order: number
          menu_item_id: string
          modifier_group_id: string
        }
        ComputedFields: never
        Insert: {
          display_order?: number
          menu_item_id: string
          modifier_group_id: string
        }
        Update: {
          display_order?: number
          menu_item_id?: string
          modifier_group_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "menu_item_modifiers_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "menu_item_modifiers_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "v_low_stock_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "menu_item_modifiers_modifier_group_id_fkey"
            columns: ["modifier_group_id"]
            isOneToOne: false
            referencedRelation: "modifier_groups"
            referencedColumns: ["id"]
          },
        ]
      }
      menu_items: {
        Row: {
          allergens: string[]
          availability_schedule: NonNullable<Json>
          available_channels: string[]
          branch_id: string
          calories: number | null
          carbs_g: number | null
          category_id: string | null
          cost: number | null
          created_at: string
          description: string | null
          description_translations: NonNullable<Json>
          dietary_tags: string[]
          display_order: number
          fat_g: number | null
          id: string
          image_url: string | null
          image_urls: NonNullable<Json>
          import_job_id: string | null
          is_active: boolean
          is_new: boolean
          is_recommended: boolean
          layout_config: Json | null
          lead_hours: number
          low_stock_threshold: number
          min_qty: number
          name: string
          name_translations: NonNullable<Json>
          out_of_stock: boolean
          prep_time_minutes: number | null
          price: number
          protein_g: number | null
          rating: number | null
          requires_age_verification: boolean
          review_count: number
          sell_unit: string
          serves: number | null
          serving_size: string | null
          slug: string | null
          sodium_mg: number | null
          sold_out_until: string | null
          station: string | null
          stock_quantity: number | null
          sugar_g: number | null
          track_stock: boolean
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          allergens?: string[]
          availability_schedule?: NonNullable<Json>
          available_channels?: string[]
          branch_id: string
          calories?: number | null
          carbs_g?: number | null
          category_id?: string | null
          cost?: number | null
          created_at?: string
          description?: string | null
          description_translations?: NonNullable<Json>
          dietary_tags?: string[]
          display_order?: number
          fat_g?: number | null
          id?: string
          image_url?: string | null
          image_urls?: NonNullable<Json>
          import_job_id?: string | null
          is_active?: boolean
          is_new?: boolean
          is_recommended?: boolean
          layout_config?: Json | null
          lead_hours?: number
          low_stock_threshold?: number
          min_qty?: number
          name: string
          name_translations?: NonNullable<Json>
          out_of_stock?: never
          prep_time_minutes?: number | null
          price: number
          protein_g?: number | null
          rating?: number | null
          requires_age_verification?: boolean
          review_count?: number
          sell_unit?: string
          serves?: number | null
          serving_size?: string | null
          slug?: string | null
          sodium_mg?: number | null
          sold_out_until?: string | null
          station?: string | null
          stock_quantity?: number | null
          sugar_g?: number | null
          track_stock?: boolean
          updated_at?: string
        }
        Update: {
          allergens?: string[]
          availability_schedule?: NonNullable<Json>
          available_channels?: string[]
          branch_id?: string
          calories?: number | null
          carbs_g?: number | null
          category_id?: string | null
          cost?: number | null
          created_at?: string
          description?: string | null
          description_translations?: NonNullable<Json>
          dietary_tags?: string[]
          display_order?: number
          fat_g?: number | null
          id?: string
          image_url?: string | null
          image_urls?: NonNullable<Json>
          import_job_id?: string | null
          is_active?: boolean
          is_new?: boolean
          is_recommended?: boolean
          layout_config?: Json | null
          lead_hours?: number
          low_stock_threshold?: number
          min_qty?: number
          name?: string
          name_translations?: NonNullable<Json>
          out_of_stock?: never
          prep_time_minutes?: number | null
          price?: number
          protein_g?: number | null
          rating?: number | null
          requires_age_verification?: boolean
          review_count?: number
          sell_unit?: string
          serves?: number | null
          serving_size?: string | null
          slug?: string | null
          sodium_mg?: number | null
          sold_out_until?: string | null
          station?: string | null
          stock_quantity?: number | null
          sugar_g?: number | null
          track_stock?: boolean
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "menu_items_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "menu_items_branch_id_station_fkey"
            columns: ["branch_id", "station"]
            isOneToOne: false
            referencedRelation: "kitchen_stations"
            referencedColumns: ["branch_id", "key"]
          },
          {
            foreignKeyName: "menu_items_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "menu_categories"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "menu_items_import_job_id_fkey"
            columns: ["import_job_id"]
            isOneToOne: false
            referencedRelation: "menu_import_jobs"
            referencedColumns: ["id"]
          },
        ]
      }
      modifier_groups: {
        Row: {
          branch_id: string
          created_at: string
          display_order: number
          free_quantity: number
          id: string
          import_job_id: string | null
          is_required: boolean
          kind: string
          max_select: number | null
          min_select: number
          name: string
          name_translations: NonNullable<Json>
          owner_menu_item_id: string | null
          selection_type: string
          source_group_id: string | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string
          display_order?: number
          free_quantity?: number
          id?: string
          import_job_id?: string | null
          is_required?: boolean
          kind?: string
          max_select?: number | null
          min_select?: number
          name: string
          name_translations?: NonNullable<Json>
          owner_menu_item_id?: string | null
          selection_type: string
          source_group_id?: string | null
        }
        Update: {
          branch_id?: string
          created_at?: string
          display_order?: number
          free_quantity?: number
          id?: string
          import_job_id?: string | null
          is_required?: boolean
          kind?: string
          max_select?: number | null
          min_select?: number
          name?: string
          name_translations?: NonNullable<Json>
          owner_menu_item_id?: string | null
          selection_type?: string
          source_group_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "modifier_groups_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "modifier_groups_import_job_id_fkey"
            columns: ["import_job_id"]
            isOneToOne: false
            referencedRelation: "menu_import_jobs"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "modifier_groups_owner_menu_item_id_fkey"
            columns: ["owner_menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "modifier_groups_owner_menu_item_id_fkey"
            columns: ["owner_menu_item_id"]
            isOneToOne: false
            referencedRelation: "v_low_stock_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "modifier_groups_source_group_id_fkey"
            columns: ["source_group_id"]
            isOneToOne: false
            referencedRelation: "modifier_groups"
            referencedColumns: ["id"]
          },
        ]
      }
      modifier_option_rules: {
        Row: {
          created_at: string
          effect: string
          id: string
          max_select: number | null
          min_select: number | null
          option_id: string
          target_group_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          effect: string
          id?: string
          max_select?: number | null
          min_select?: number | null
          option_id: string
          target_group_id: string
        }
        Update: {
          created_at?: string
          effect?: string
          id?: string
          max_select?: number | null
          min_select?: number | null
          option_id?: string
          target_group_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "modifier_option_rules_option_id_fkey"
            columns: ["option_id"]
            isOneToOne: false
            referencedRelation: "modifier_options"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "modifier_option_rules_target_group_id_fkey"
            columns: ["target_group_id"]
            isOneToOne: false
            referencedRelation: "modifier_groups"
            referencedColumns: ["id"]
          },
        ]
      }
      modifier_options: {
        Row: {
          created_at: string
          display_order: number
          group_id: string
          id: string
          is_active: boolean
          is_default: boolean
          max_quantity: number
          name: string
          name_translations: NonNullable<Json>
          price_delta: number
          serves: number | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          display_order?: number
          group_id: string
          id?: string
          is_active?: boolean
          is_default?: boolean
          max_quantity?: number
          name: string
          name_translations?: NonNullable<Json>
          price_delta?: number
          serves?: number | null
        }
        Update: {
          created_at?: string
          display_order?: number
          group_id?: string
          id?: string
          is_active?: boolean
          is_default?: boolean
          max_quantity?: number
          name?: string
          name_translations?: NonNullable<Json>
          price_delta?: number
          serves?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "modifier_options_group_id_fkey"
            columns: ["group_id"]
            isOneToOne: false
            referencedRelation: "modifier_groups"
            referencedColumns: ["id"]
          },
        ]
      }
      notifications_outbox: {
        Row: {
          attempts: number
          branch_id: string | null
          channel: string
          created_at: string
          id: string
          last_error: string | null
          recipient_id: string
          recipient_type: string
          scheduled_for: string
          sent_at: string | null
          status: string
          template: string
          variables: NonNullable<Json>
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          branch_id?: string | null
          channel: string
          created_at?: string
          id?: string
          last_error?: string | null
          recipient_id: string
          recipient_type: string
          scheduled_for?: string
          sent_at?: string | null
          status?: string
          template: string
          variables?: NonNullable<Json>
        }
        Update: {
          attempts?: number
          branch_id?: string | null
          channel?: string
          created_at?: string
          id?: string
          last_error?: string | null
          recipient_id?: string
          recipient_type?: string
          scheduled_for?: string
          sent_at?: string | null
          status?: string
          template?: string
          variables?: NonNullable<Json>
        }
        Relationships: [
          {
            foreignKeyName: "notifications_outbox_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      order_items: {
        Row: {
          category_position: number | null
          combo_contents: Json | null
          combo_id: string | null
          created_at: string
          group_participant_id: string | null
          id: string
          is_custom: boolean
          item_image_url: string | null
          item_name: string
          item_position: number | null
          menu_item_id: string | null
          modifier_total: number
          modifiers: NonNullable<Json>
          notes: string | null
          order_id: string
          prep_status: string
          quantity: number
          recipient_name: string | null
          station: string | null
          stock_taken: Json | null
          subtotal: number
          unit_price: number
        }
        ComputedFields: never
        Insert: {
          category_position?: number | null
          combo_contents?: Json | null
          combo_id?: string | null
          created_at?: string
          group_participant_id?: string | null
          id?: string
          is_custom?: boolean
          item_image_url?: string | null
          item_name: string
          item_position?: number | null
          menu_item_id?: string | null
          modifier_total?: number
          modifiers?: NonNullable<Json>
          notes?: string | null
          order_id: string
          prep_status?: string
          quantity: number
          recipient_name?: string | null
          station?: string | null
          stock_taken?: Json | null
          subtotal: number
          unit_price: number
        }
        Update: {
          category_position?: number | null
          combo_contents?: Json | null
          combo_id?: string | null
          created_at?: string
          group_participant_id?: string | null
          id?: string
          is_custom?: boolean
          item_image_url?: string | null
          item_name?: string
          item_position?: number | null
          menu_item_id?: string | null
          modifier_total?: number
          modifiers?: NonNullable<Json>
          notes?: string | null
          order_id?: string
          prep_status?: string
          quantity?: number
          recipient_name?: string | null
          station?: string | null
          stock_taken?: Json | null
          subtotal?: number
          unit_price?: number
        }
        Relationships: [
          {
            foreignKeyName: "order_items_combo_id_fkey"
            columns: ["combo_id"]
            isOneToOne: false
            referencedRelation: "combo_sets"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_items_combo_id_fkey"
            columns: ["combo_id"]
            isOneToOne: false
            referencedRelation: "v_active_combos"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_items_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_items_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "v_low_stock_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_items_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      order_ratings: {
        Row: {
          branch_id: string
          comment: string | null
          created_at: string
          customer_id: string
          delivery_stars: number | null
          driver_comment: string | null
          driver_id: string | null
          food_stars: number | null
          id: string
          order_id: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          comment?: string | null
          created_at?: string
          customer_id: string
          delivery_stars?: number | null
          driver_comment?: string | null
          driver_id?: string | null
          food_stars?: number | null
          id?: string
          order_id: string
        }
        Update: {
          branch_id?: string
          comment?: string | null
          created_at?: string
          customer_id?: string
          delivery_stars?: number | null
          driver_comment?: string | null
          driver_id?: string | null
          food_stars?: number | null
          id?: string
          order_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "order_ratings_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_ratings_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_ratings_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: false
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_ratings_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      order_tip_splits: {
        Row: {
          branch_id: string
          channel: Database["public"]["Enums"]["order_channel"]
          created_at: string
          driver_cut: number
          house_cut: number
          id: string
          order_id: string
          staff_cut: number
          tip_amount: number
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          channel: Database["public"]["Enums"]["order_channel"]
          created_at?: string
          driver_cut?: number
          house_cut?: number
          id?: string
          order_id: string
          staff_cut?: number
          tip_amount?: number
        }
        Update: {
          branch_id?: string
          channel?: Database["public"]["Enums"]["order_channel"]
          created_at?: string
          driver_cut?: number
          house_cut?: number
          id?: string
          order_id?: string
          staff_cut?: number
          tip_amount?: number
        }
        Relationships: [
          {
            foreignKeyName: "order_tip_splits_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_tip_splits_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      orders: {
        Row: {
          awaiting_payment: boolean
          branch_id: string
          cancellation_reason: string | null
          channel: Database["public"]["Enums"]["order_channel"]
          completed_at: string | null
          confirmed_at: string | null
          corporate_account_id: string | null
          corporate_amount: number
          created_at: string
          customer_id: string | null
          customer_name: string | null
          customer_notes: string | null
          customer_phone: string | null
          delivery_address: Json | null
          delivery_fee: number
          device_id: string | null
          discount_amount: number
          group_order_id: string | null
          group_round_id: string | null
          held: boolean
          id: string
          kitchen_notes: string | null
          marketing_link_id: string | null
          meal_credit_amount: number
          order_number: string
          payment_plan: string | null
          prep_minutes: number | null
          promo_code: string | null
          promo_discount: number
          schedule_window_minutes: number | null
          scheduled_for: string | null
          service_charge: number
          service_fee: number
          session_id: string | null
          session_seq: number | null
          source: string
          staff_id: string | null
          status: Database["public"]["Enums"]["order_status"]
          status_history: NonNullable<Json>
          subtotal: number
          table_id: string | null
          tax_amount: number
          tip_amount: number
          total: number
        }
        ComputedFields: never
        Insert: {
          awaiting_payment?: boolean
          branch_id: string
          cancellation_reason?: string | null
          channel: Database["public"]["Enums"]["order_channel"]
          completed_at?: string | null
          confirmed_at?: string | null
          corporate_account_id?: string | null
          corporate_amount?: number
          created_at?: string
          customer_id?: string | null
          customer_name?: string | null
          customer_notes?: string | null
          customer_phone?: string | null
          delivery_address?: Json | null
          delivery_fee?: number
          device_id?: string | null
          discount_amount?: number
          group_order_id?: string | null
          group_round_id?: string | null
          held?: boolean
          id?: string
          kitchen_notes?: string | null
          marketing_link_id?: string | null
          meal_credit_amount?: number
          order_number: string
          payment_plan?: string | null
          prep_minutes?: number | null
          promo_code?: string | null
          promo_discount?: number
          schedule_window_minutes?: number | null
          scheduled_for?: string | null
          service_charge?: number
          service_fee?: number
          session_id?: string | null
          session_seq?: number | null
          source?: string
          staff_id?: string | null
          status?: Database["public"]["Enums"]["order_status"]
          status_history?: NonNullable<Json>
          subtotal: number
          table_id?: string | null
          tax_amount?: number
          tip_amount?: number
          total: number
        }
        Update: {
          awaiting_payment?: boolean
          branch_id?: string
          cancellation_reason?: string | null
          channel?: Database["public"]["Enums"]["order_channel"]
          completed_at?: string | null
          confirmed_at?: string | null
          corporate_account_id?: string | null
          corporate_amount?: number
          created_at?: string
          customer_id?: string | null
          customer_name?: string | null
          customer_notes?: string | null
          customer_phone?: string | null
          delivery_address?: Json | null
          delivery_fee?: number
          device_id?: string | null
          discount_amount?: number
          group_order_id?: string | null
          group_round_id?: string | null
          held?: boolean
          id?: string
          kitchen_notes?: string | null
          marketing_link_id?: string | null
          meal_credit_amount?: number
          order_number?: string
          payment_plan?: string | null
          prep_minutes?: number | null
          promo_code?: string | null
          promo_discount?: number
          schedule_window_minutes?: number | null
          scheduled_for?: string | null
          service_charge?: number
          service_fee?: number
          session_id?: string | null
          session_seq?: number | null
          source?: string
          staff_id?: string | null
          status?: Database["public"]["Enums"]["order_status"]
          status_history?: NonNullable<Json>
          subtotal?: number
          table_id?: string | null
          tax_amount?: number
          tip_amount?: number
          total?: number
        }
        Relationships: [
          {
            foreignKeyName: "fk_orders_customer"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_corporate_account_id_fkey"
            columns: ["corporate_account_id"]
            isOneToOne: false
            referencedRelation: "corporate_accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_group_order_id_fkey"
            columns: ["group_order_id"]
            isOneToOne: false
            referencedRelation: "group_orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_marketing_link_id_fkey"
            columns: ["marketing_link_id"]
            isOneToOne: false
            referencedRelation: "marketing_links"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "table_sessions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_staff_id_fkey"
            columns: ["staff_id"]
            isOneToOne: false
            referencedRelation: "staff_members"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_table_id_fkey"
            columns: ["table_id"]
            isOneToOne: false
            referencedRelation: "tables"
            referencedColumns: ["id"]
          },
        ]
      }
      pay_links: {
        Row: {
          amount: number
          branch_id: string
          cancelled_at: string | null
          capture_method: string
          created_at: string
          created_by: string | null
          expires_at: string
          group_participant_id: string | null
          id: string
          installment_id: string | null
          order_id: string | null
          payer_email: string | null
          payer_name: string | null
          payer_user_id: string | null
          payment_id: string | null
          purpose: string
          token_hash: string
          used_at: string | null
        }
        ComputedFields: never
        Insert: {
          amount: number
          branch_id: string
          cancelled_at?: string | null
          capture_method?: string
          created_at?: string
          created_by?: string | null
          expires_at: string
          group_participant_id?: string | null
          id?: string
          installment_id?: string | null
          order_id?: string | null
          payer_email?: string | null
          payer_name?: string | null
          payer_user_id?: string | null
          payment_id?: string | null
          purpose: string
          token_hash: string
          used_at?: string | null
        }
        Update: {
          amount?: number
          branch_id?: string
          cancelled_at?: string | null
          capture_method?: string
          created_at?: string
          created_by?: string | null
          expires_at?: string
          group_participant_id?: string | null
          id?: string
          installment_id?: string | null
          order_id?: string | null
          payer_email?: string | null
          payer_name?: string | null
          payer_user_id?: string | null
          payment_id?: string | null
          purpose?: string
          token_hash?: string
          used_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "pay_links_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pay_links_group_participant_fkey"
            columns: ["group_participant_id"]
            isOneToOne: false
            referencedRelation: "group_participants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pay_links_installment_id_fkey"
            columns: ["installment_id"]
            isOneToOne: false
            referencedRelation: "payment_installments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pay_links_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pay_links_payment_id_fkey"
            columns: ["payment_id"]
            isOneToOne: false
            referencedRelation: "payments"
            referencedColumns: ["id"]
          },
        ]
      }
      payment_installments: {
        Row: {
          amount: number
          attempts: number
          blocks_release: boolean
          branch_id: string
          collect: string
          created_at: string
          due_at: string
          id: string
          kind: string
          last_error: string | null
          next_attempt_at: string
          paid_at: string | null
          payment_id: string | null
          schedule_id: string
          seq: number
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount: number
          attempts?: number
          blocks_release?: boolean
          branch_id: string
          collect: string
          created_at?: string
          due_at: string
          id?: string
          kind: string
          last_error?: string | null
          next_attempt_at: string
          paid_at?: string | null
          payment_id?: string | null
          schedule_id: string
          seq: number
          status?: string
          updated_at?: string
        }
        Update: {
          amount?: number
          attempts?: number
          blocks_release?: boolean
          branch_id?: string
          collect?: string
          created_at?: string
          due_at?: string
          id?: string
          kind?: string
          last_error?: string | null
          next_attempt_at?: string
          paid_at?: string | null
          payment_id?: string | null
          schedule_id?: string
          seq?: number
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "payment_installments_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_installments_payment_id_fkey"
            columns: ["payment_id"]
            isOneToOne: false
            referencedRelation: "payments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_installments_schedule_id_fkey"
            columns: ["schedule_id"]
            isOneToOne: false
            referencedRelation: "payment_schedules"
            referencedColumns: ["id"]
          },
        ]
      }
      payment_refunds: {
        Row: {
          amount: number
          branch_id: string
          created_at: string
          created_by: string | null
          id: string
          order_id: string | null
          payment_id: string
          reason: string | null
          status: string
          stripe_refund_id: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount: number
          branch_id: string
          created_at?: string
          created_by?: string | null
          id?: string
          order_id?: string | null
          payment_id: string
          reason?: string | null
          status?: string
          stripe_refund_id?: string | null
          updated_at?: string
        }
        Update: {
          amount?: number
          branch_id?: string
          created_at?: string
          created_by?: string | null
          id?: string
          order_id?: string | null
          payment_id?: string
          reason?: string | null
          status?: string
          stripe_refund_id?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "payment_refunds_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_refunds_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_refunds_payment_id_fkey"
            columns: ["payment_id"]
            isOneToOne: false
            referencedRelation: "payments"
            referencedColumns: ["id"]
          },
        ]
      }
      payment_schedules: {
        Row: {
          branch_id: string
          created_at: string
          feature: string
          id: string
          order_id: string | null
          payer_email: string | null
          payer_name: string | null
          payer_user_id: string | null
          policy: NonNullable<Json>
          saved_payment_method_id: string | null
          status: string
          subject: string
          subject_id: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string
          feature: string
          id?: string
          order_id?: string | null
          payer_email?: string | null
          payer_name?: string | null
          payer_user_id?: string | null
          policy?: NonNullable<Json>
          saved_payment_method_id?: string | null
          status?: string
          subject: string
          subject_id?: string | null
          updated_at?: string
        }
        Update: {
          branch_id?: string
          created_at?: string
          feature?: string
          id?: string
          order_id?: string | null
          payer_email?: string | null
          payer_name?: string | null
          payer_user_id?: string | null
          policy?: NonNullable<Json>
          saved_payment_method_id?: string | null
          status?: string
          subject?: string
          subject_id?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "payment_schedules_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_schedules_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_schedules_saved_payment_method_id_fkey"
            columns: ["saved_payment_method_id"]
            isOneToOne: false
            referencedRelation: "saved_payment_methods"
            referencedColumns: ["id"]
          },
        ]
      }
      payments: {
        Row: {
          amount: number
          authorized_amount: number | null
          branch_id: string
          capture_before: string | null
          capture_due_at: string | null
          capture_method: string
          confirmed_at: string | null
          confirmed_by: string | null
          created_at: string
          gateway: string | null
          gateway_charge_id: string | null
          gateway_metadata: NonNullable<Json>
          group_participant_id: string | null
          id: string
          installment_id: string | null
          is_guarantee: boolean
          method: string
          off_session: boolean
          order_id: string | null
          paid_at: string | null
          payer_email: string | null
          payer_name: string | null
          payer_user_id: string | null
          proof_image_url: string | null
          refund_due: number | null
          release_requested_at: string | null
          saved_payment_method_id: string | null
          status: Database["public"]["Enums"]["payment_status"]
        }
        ComputedFields: never
        Insert: {
          amount: number
          authorized_amount?: number | null
          branch_id: string
          capture_before?: string | null
          capture_due_at?: string | null
          capture_method?: string
          confirmed_at?: string | null
          confirmed_by?: string | null
          created_at?: string
          gateway?: string | null
          gateway_charge_id?: string | null
          gateway_metadata?: NonNullable<Json>
          group_participant_id?: string | null
          id?: string
          installment_id?: string | null
          is_guarantee?: boolean
          method: string
          off_session?: boolean
          order_id?: string | null
          paid_at?: string | null
          payer_email?: string | null
          payer_name?: string | null
          payer_user_id?: string | null
          proof_image_url?: string | null
          refund_due?: number | null
          release_requested_at?: string | null
          saved_payment_method_id?: string | null
          status?: Database["public"]["Enums"]["payment_status"]
        }
        Update: {
          amount?: number
          authorized_amount?: number | null
          branch_id?: string
          capture_before?: string | null
          capture_due_at?: string | null
          capture_method?: string
          confirmed_at?: string | null
          confirmed_by?: string | null
          created_at?: string
          gateway?: string | null
          gateway_charge_id?: string | null
          gateway_metadata?: NonNullable<Json>
          group_participant_id?: string | null
          id?: string
          installment_id?: string | null
          is_guarantee?: boolean
          method?: string
          off_session?: boolean
          order_id?: string | null
          paid_at?: string | null
          payer_email?: string | null
          payer_name?: string | null
          payer_user_id?: string | null
          proof_image_url?: string | null
          refund_due?: number | null
          release_requested_at?: string | null
          saved_payment_method_id?: string | null
          status?: Database["public"]["Enums"]["payment_status"]
        }
        Relationships: [
          {
            foreignKeyName: "payments_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payments_confirmed_by_fkey"
            columns: ["confirmed_by"]
            isOneToOne: false
            referencedRelation: "staff_members"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payments_group_participant_fkey"
            columns: ["group_participant_id"]
            isOneToOne: false
            referencedRelation: "group_participants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payments_installment_fkey"
            columns: ["installment_id"]
            isOneToOne: false
            referencedRelation: "payment_installments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payments_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payments_saved_payment_method_fkey"
            columns: ["saved_payment_method_id"]
            isOneToOne: false
            referencedRelation: "saved_payment_methods"
            referencedColumns: ["id"]
          },
        ]
      }
      peak_hour_bonuses: {
        Row: {
          branch_id: string
          created_at: string | null
          days_of_week: number[]
          end_time: string
          id: string
          is_active: boolean
          multiplier: number
          name: string
          start_time: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string | null
          days_of_week?: number[]
          end_time: string
          id?: string
          is_active?: boolean
          multiplier?: number
          name: string
          start_time: string
        }
        Update: {
          branch_id?: string
          created_at?: string | null
          days_of_week?: number[]
          end_time?: string
          id?: string
          is_active?: boolean
          multiplier?: number
          name?: string
          start_time?: string
        }
        Relationships: [
          {
            foreignKeyName: "peak_hour_bonuses_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      platform_settings: {
        Row: {
          billing: NonNullable<Json>
          defaults: NonNullable<Json>
          features: NonNullable<Json>
          id: number
          penalty: NonNullable<Json>
          tips: NonNullable<Json>
          updated_at: string
          updated_by: string | null
        }
        ComputedFields: never
        Insert: {
          billing?: NonNullable<Json>
          defaults?: NonNullable<Json>
          features?: NonNullable<Json>
          id?: number
          penalty?: NonNullable<Json>
          tips?: NonNullable<Json>
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          billing?: NonNullable<Json>
          defaults?: NonNullable<Json>
          features?: NonNullable<Json>
          id?: number
          penalty?: NonNullable<Json>
          tips?: NonNullable<Json>
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: []
      }
      pos_links: {
        Row: {
          branch_id: string
          external_id: string
          external_type: string
          external_version: number | null
          id: string
          integration_id: string
          local_id: string
          local_table: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          external_id: string
          external_type: string
          external_version?: number | null
          id?: string
          integration_id: string
          local_id: string
          local_table: string
          updated_at?: string
        }
        Update: {
          branch_id?: string
          external_id?: string
          external_type?: string
          external_version?: number | null
          id?: string
          integration_id?: string
          local_id?: string
          local_table?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "pos_links_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pos_links_integration_id_fkey"
            columns: ["integration_id"]
            isOneToOne: false
            referencedRelation: "integrations"
            referencedColumns: ["id"]
          },
        ]
      }
      promo_redemptions: {
        Row: {
          amount_off: number
          customer_id: string | null
          id: string
          order_id: string | null
          promo_id: string
          redeemed_at: string
          returned_at: string | null
        }
        ComputedFields: never
        Insert: {
          amount_off: number
          customer_id?: string | null
          id?: string
          order_id?: string | null
          promo_id: string
          redeemed_at?: string
          returned_at?: string | null
        }
        Update: {
          amount_off?: number
          customer_id?: string | null
          id?: string
          order_id?: string | null
          promo_id?: string
          redeemed_at?: string
          returned_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "promo_redemptions_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "promo_redemptions_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "promo_redemptions_promo_id_fkey"
            columns: ["promo_id"]
            isOneToOne: false
            referencedRelation: "promos"
            referencedColumns: ["id"]
          },
        ]
      }
      promos: {
        Row: {
          branch_id: string
          code: string
          created_at: string
          ends_at: string | null
          id: string
          is_active: boolean
          kind: string
          max_redemptions: number | null
          min_subtotal: number
          per_customer_limit: number
          redemption_count: number
          starts_at: string
          value: number
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          code: string
          created_at?: string
          ends_at?: string | null
          id?: string
          is_active?: boolean
          kind: string
          max_redemptions?: number | null
          min_subtotal?: number
          per_customer_limit?: number
          redemption_count?: number
          starts_at?: string
          value?: number
        }
        Update: {
          branch_id?: string
          code?: string
          created_at?: string
          ends_at?: string | null
          id?: string
          is_active?: boolean
          kind?: string
          max_redemptions?: number | null
          min_subtotal?: number
          per_customer_limit?: number
          redemption_count?: number
          starts_at?: string
          value?: number
        }
        Relationships: [
          {
            foreignKeyName: "promos_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      push_subscriptions: {
        Row: {
          auth: string
          created_at: string
          endpoint: string
          id: string
          last_used_at: string | null
          p256dh: string
          recipient_id: string
          recipient_type: string
          user_agent: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          auth: string
          created_at?: string
          endpoint: string
          id?: string
          last_used_at?: string | null
          p256dh: string
          recipient_id: string
          recipient_type: string
          user_agent?: string | null
          user_id: string
        }
        Update: {
          auth?: string
          created_at?: string
          endpoint?: string
          id?: string
          last_used_at?: string | null
          p256dh?: string
          recipient_id?: string
          recipient_type?: string
          user_agent?: string | null
          user_id?: string
        }
        Relationships: []
      }
      rate_limits: {
        Row: {
          bucket_key: string
          count: number
          window_start: string
        }
        ComputedFields: never
        Insert: {
          bucket_key: string
          count?: number
          window_start: string
        }
        Update: {
          bucket_key?: string
          count?: number
          window_start?: string
        }
        Relationships: []
      }
      recurring_orders: {
        Row: {
          branch_id: string
          cadence: string
          cart: NonNullable<Json>
          created_at: string | null
          customer_id: string
          day_of_week: number | null
          hour_of_day: number
          id: string
          is_active: boolean
          last_run_at: string | null
          next_run_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          cadence: string
          cart: NonNullable<Json>
          created_at?: string | null
          customer_id: string
          day_of_week?: number | null
          hour_of_day?: number
          id?: string
          is_active?: boolean
          last_run_at?: string | null
          next_run_at: string
        }
        Update: {
          branch_id?: string
          cadence?: string
          cart?: NonNullable<Json>
          created_at?: string | null
          customer_id?: string
          day_of_week?: number | null
          hour_of_day?: number
          id?: string
          is_active?: boolean
          last_run_at?: string | null
          next_run_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "recurring_orders_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recurring_orders_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
        ]
      }
      referral_codes: {
        Row: {
          code: string
          created_at: string | null
          reward_points: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          code: string
          created_at?: string | null
          reward_points?: number
          user_id: string
        }
        Update: {
          code?: string
          created_at?: string | null
          reward_points?: number
          user_id?: string
        }
        Relationships: []
      }
      referral_redemptions: {
        Row: {
          created_at: string | null
          id: string
          order_id: string | null
          referred_customer_id: string
          referrer_user_id: string
          reward_points: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string | null
          id?: string
          order_id?: string | null
          referred_customer_id: string
          referrer_user_id: string
          reward_points: number
        }
        Update: {
          created_at?: string | null
          id?: string
          order_id?: string | null
          referred_customer_id?: string
          referrer_user_id?: string
          reward_points?: number
        }
        Relationships: [
          {
            foreignKeyName: "referral_redemptions_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "referral_redemptions_referred_customer_id_fkey"
            columns: ["referred_customer_id"]
            isOneToOne: true
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
        ]
      }
      restaurants: {
        Row: {
          brand_settings: NonNullable<Json>
          created_at: string
          custom_domain: string | null
          feature_overrides: NonNullable<Json>
          franchise_group_id: string | null
          id: string
          loyalty_scope: string
          loyalty_settings: NonNullable<Json>
          name: string
          owner_user_id: string
          slug: string
          storefront: NonNullable<Json>
          stripe_customer_id: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          brand_settings?: NonNullable<Json>
          created_at?: string
          custom_domain?: string | null
          feature_overrides?: NonNullable<Json>
          franchise_group_id?: string | null
          id?: string
          loyalty_scope?: string
          loyalty_settings?: NonNullable<Json>
          name: string
          owner_user_id: string
          slug: string
          storefront?: NonNullable<Json>
          stripe_customer_id?: string | null
          updated_at?: string
        }
        Update: {
          brand_settings?: NonNullable<Json>
          created_at?: string
          custom_domain?: string | null
          feature_overrides?: NonNullable<Json>
          franchise_group_id?: string | null
          id?: string
          loyalty_scope?: string
          loyalty_settings?: NonNullable<Json>
          name?: string
          owner_user_id?: string
          slug?: string
          storefront?: NonNullable<Json>
          stripe_customer_id?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "restaurants_franchise_group_id_fkey"
            columns: ["franchise_group_id"]
            isOneToOne: false
            referencedRelation: "franchise_groups"
            referencedColumns: ["id"]
          },
        ]
      }
      restock_log: {
        Row: {
          branch_id: string
          cost_per_unit: number | null
          created_at: string | null
          created_by: string | null
          delta: number
          id: string
          menu_item_id: string
          notes: string | null
          supplier: string | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          cost_per_unit?: number | null
          created_at?: string | null
          created_by?: string | null
          delta: number
          id?: string
          menu_item_id: string
          notes?: string | null
          supplier?: string | null
        }
        Update: {
          branch_id?: string
          cost_per_unit?: number | null
          created_at?: string | null
          created_by?: string | null
          delta?: number
          id?: string
          menu_item_id?: string
          notes?: string | null
          supplier?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "restock_log_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "restock_log_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "restock_log_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "v_low_stock_items"
            referencedColumns: ["id"]
          },
        ]
      }
      role_capabilities: {
        Row: {
          capability: string
          role: string
        }
        ComputedFields: never
        Insert: {
          capability: string
          role: string
        }
        Update: {
          capability?: string
          role?: string
        }
        Relationships: []
      }
      saved_payment_methods: {
        Row: {
          allow_redisplay: string | null
          brand: string | null
          consent_at: string | null
          consent_text_version: string | null
          created_at: string
          detached_at: string | null
          exp_month: number | null
          exp_year: number | null
          id: string
          last4: string | null
          stripe_account_id: string
          stripe_customer_row_id: string
          stripe_payment_method_id: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          allow_redisplay?: string | null
          brand?: string | null
          consent_at?: string | null
          consent_text_version?: string | null
          created_at?: string
          detached_at?: string | null
          exp_month?: number | null
          exp_year?: number | null
          id?: string
          last4?: string | null
          stripe_account_id: string
          stripe_customer_row_id: string
          stripe_payment_method_id: string
          updated_at?: string
          user_id: string
        }
        Update: {
          allow_redisplay?: string | null
          brand?: string | null
          consent_at?: string | null
          consent_text_version?: string | null
          created_at?: string
          detached_at?: string | null
          exp_month?: number | null
          exp_year?: number | null
          id?: string
          last4?: string | null
          stripe_account_id?: string
          stripe_customer_row_id?: string
          stripe_payment_method_id?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "saved_payment_methods_stripe_customer_row_id_fkey"
            columns: ["stripe_customer_row_id"]
            isOneToOne: false
            referencedRelation: "stripe_customers"
            referencedColumns: ["id"]
          },
        ]
      }
      signage_pairings: {
        Row: {
          code: string
          expires_at: string
          secret_hash: string
        }
        ComputedFields: never
        Insert: {
          code: string
          expires_at?: string
          secret_hash: string
        }
        Update: {
          code?: string
          expires_at?: string
          secret_hash?: string
        }
        Relationships: []
      }
      signage_playlists: {
        Row: {
          branch_id: string
          created_at: string
          id: string
          name: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string
          id?: string
          name: string
        }
        Update: {
          branch_id?: string
          created_at?: string
          id?: string
          name?: string
        }
        Relationships: [
          {
            foreignKeyName: "signage_playlists_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      signage_screens: {
        Row: {
          branch_id: string
          created_at: string
          id: string
          last_seen_at: string | null
          locale: string
          name: string
          orientation: string
          playlist_id: string | null
          token_hash: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string
          id?: string
          last_seen_at?: string | null
          locale?: string
          name: string
          orientation?: string
          playlist_id?: string | null
          token_hash: string
        }
        Update: {
          branch_id?: string
          created_at?: string
          id?: string
          last_seen_at?: string | null
          locale?: string
          name?: string
          orientation?: string
          playlist_id?: string | null
          token_hash?: string
        }
        Relationships: [
          {
            foreignKeyName: "signage_screens_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "signage_screens_playlist_fkey"
            columns: ["playlist_id", "branch_id"]
            isOneToOne: false
            referencedRelation: "signage_playlists"
            referencedColumns: ["id", "branch_id"]
          },
        ]
      }
      signage_slides: {
        Row: {
          branch_id: string
          content: NonNullable<Json>
          created_at: string
          days: number[] | null
          duration_seconds: number
          end_time: string | null
          id: string
          is_active: boolean
          kind: string
          playlist_id: string
          position: number
          start_time: string | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          content?: NonNullable<Json>
          created_at?: string
          days?: number[] | null
          duration_seconds?: number
          end_time?: string | null
          id?: string
          is_active?: boolean
          kind: string
          playlist_id: string
          position?: number
          start_time?: string | null
        }
        Update: {
          branch_id?: string
          content?: NonNullable<Json>
          created_at?: string
          days?: number[] | null
          duration_seconds?: number
          end_time?: string | null
          id?: string
          is_active?: boolean
          kind?: string
          playlist_id?: string
          position?: number
          start_time?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "signage_slides_playlist_fkey"
            columns: ["playlist_id", "branch_id"]
            isOneToOne: false
            referencedRelation: "signage_playlists"
            referencedColumns: ["id", "branch_id"]
          },
        ]
      }
      staff_members: {
        Row: {
          accepted_at: string | null
          branch_id: string | null
          created_at: string
          id: string
          invited_at: string
          invited_email: string | null
          permissions: string[]
          pin_hash: string | null
          preferred_language: string | null
          restaurant_id: string
          role: Database["public"]["Enums"]["staff_role"]
          status: Database["public"]["Enums"]["staff_status"]
          updated_at: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          accepted_at?: string | null
          branch_id?: string | null
          created_at?: string
          id?: string
          invited_at?: string
          invited_email?: string | null
          permissions?: string[]
          pin_hash?: string | null
          preferred_language?: string | null
          restaurant_id: string
          role: Database["public"]["Enums"]["staff_role"]
          status?: Database["public"]["Enums"]["staff_status"]
          updated_at?: string
          user_id?: string | null
        }
        Update: {
          accepted_at?: string | null
          branch_id?: string | null
          created_at?: string
          id?: string
          invited_at?: string
          invited_email?: string | null
          permissions?: string[]
          pin_hash?: string | null
          preferred_language?: string | null
          restaurant_id?: string
          role?: Database["public"]["Enums"]["staff_role"]
          status?: Database["public"]["Enums"]["staff_status"]
          updated_at?: string
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "staff_members_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "staff_members_branch_in_restaurant_fkey"
            columns: ["branch_id", "restaurant_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id", "restaurant_id"]
          },
          {
            foreignKeyName: "staff_members_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      staff_shifts: {
        Row: {
          branch_id: string
          clocked_in_at: string
          clocked_out_at: string | null
          created_at: string | null
          id: string
          notes: string | null
          shift_role: string | null
          staff_member_id: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          clocked_in_at?: string
          clocked_out_at?: string | null
          created_at?: string | null
          id?: string
          notes?: string | null
          shift_role?: string | null
          staff_member_id: string
        }
        Update: {
          branch_id?: string
          clocked_in_at?: string
          clocked_out_at?: string | null
          created_at?: string | null
          id?: string
          notes?: string | null
          shift_role?: string | null
          staff_member_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "staff_shifts_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "staff_shifts_staff_member_id_fkey"
            columns: ["staff_member_id"]
            isOneToOne: false
            referencedRelation: "staff_members"
            referencedColumns: ["id"]
          },
        ]
      }
      stock_count_log: {
        Row: {
          branch_id: string
          counted_qty: number
          created_at: string
          created_by: string | null
          id: string
          menu_item_id: string
          notes: string | null
          previous_qty: number | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          counted_qty: number
          created_at?: string
          created_by?: string | null
          id?: string
          menu_item_id: string
          notes?: string | null
          previous_qty?: number | null
        }
        Update: {
          branch_id?: string
          counted_qty?: number
          created_at?: string
          created_by?: string | null
          id?: string
          menu_item_id?: string
          notes?: string | null
          previous_qty?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "stock_count_log_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_count_log_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_count_log_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "v_low_stock_items"
            referencedColumns: ["id"]
          },
        ]
      }
      storefront_path_aliases: {
        Row: {
          branch_id: string | null
          branch_slug: string | null
          created_at: string
          id: number
          restaurant_id: string
          restaurant_slug: string
        }
        ComputedFields: never
        Insert: {
          branch_id?: string | null
          branch_slug?: string | null
          created_at?: string
          id?: never
          restaurant_id: string
          restaurant_slug: string
        }
        Update: {
          branch_id?: string | null
          branch_slug?: string | null
          created_at?: string
          id?: never
          restaurant_id?: string
          restaurant_slug?: string
        }
        Relationships: [
          {
            foreignKeyName: "storefront_path_aliases_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "storefront_path_aliases_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      storefront_versions: {
        Row: {
          branch_id: string
          updated_at: string
          version: number
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          updated_at?: string
          version?: number
        }
        Update: {
          branch_id?: string
          updated_at?: string
          version?: number
        }
        Relationships: [
          {
            foreignKeyName: "storefront_versions_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: true
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      stripe_customers: {
        Row: {
          created_at: string
          id: string
          stripe_account_id: string
          stripe_customer_id: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          stripe_account_id: string
          stripe_customer_id: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          stripe_account_id?: string
          stripe_customer_id?: string
          user_id?: string
        }
        Relationships: []
      }
      subscription_items: {
        Row: {
          created_at: string
          id: string
          product_code: string
          quantity: number
          stripe_subscription_item_id: string | null
          subscription_id: string
          unit_price: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          product_code: string
          quantity?: number
          stripe_subscription_item_id?: string | null
          subscription_id: string
          unit_price?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          product_code?: string
          quantity?: number
          stripe_subscription_item_id?: string | null
          subscription_id?: string
          unit_price?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "subscription_items_product_code_fkey"
            columns: ["product_code"]
            isOneToOne: false
            referencedRelation: "billing_products"
            referencedColumns: ["code"]
          },
          {
            foreignKeyName: "subscription_items_subscription_id_fkey"
            columns: ["subscription_id"]
            isOneToOne: false
            referencedRelation: "subscriptions"
            referencedColumns: ["id"]
          },
        ]
      }
      subscription_plans: {
        Row: {
          code: string
          created_at: string
          id: string
          is_active: boolean
          limits: NonNullable<Json>
          monthly_price: number
          name: string
          stripe_price_id: string | null
        }
        ComputedFields: never
        Insert: {
          code: string
          created_at?: string
          id?: string
          is_active?: boolean
          limits?: NonNullable<Json>
          monthly_price: number
          name: string
          stripe_price_id?: string | null
        }
        Update: {
          code?: string
          created_at?: string
          id?: string
          is_active?: boolean
          limits?: NonNullable<Json>
          monthly_price?: number
          name?: string
          stripe_price_id?: string | null
        }
        Relationships: []
      }
      subscriptions: {
        Row: {
          billing_cycle: string
          branch_count: number
          cancel_at: string | null
          cancel_at_period_end: boolean
          cancelled_at: string | null
          card_brand: string | null
          card_exp_month: number | null
          card_exp_year: number | null
          card_last4: string | null
          created_at: string
          current_period_end: string
          current_period_start: string
          grace_until: string | null
          id: string
          next_billing_at: string | null
          payment_method_id: string | null
          plan_code: string | null
          restaurant_id: string
          status: Database["public"]["Enums"]["subscription_status"]
          stripe_customer_id: string | null
          stripe_monthly_amount: number | null
          stripe_subscription_id: string | null
          trial_ends_at: string | null
          unit_price: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          billing_cycle?: string
          branch_count?: number
          cancel_at?: string | null
          cancel_at_period_end?: boolean
          cancelled_at?: string | null
          card_brand?: string | null
          card_exp_month?: number | null
          card_exp_year?: number | null
          card_last4?: string | null
          created_at?: string
          current_period_end: string
          current_period_start: string
          grace_until?: string | null
          id?: string
          next_billing_at?: string | null
          payment_method_id?: string | null
          plan_code?: string | null
          restaurant_id: string
          status?: Database["public"]["Enums"]["subscription_status"]
          stripe_customer_id?: string | null
          stripe_monthly_amount?: number | null
          stripe_subscription_id?: string | null
          trial_ends_at?: string | null
          unit_price: number
          updated_at?: string
        }
        Update: {
          billing_cycle?: string
          branch_count?: number
          cancel_at?: string | null
          cancel_at_period_end?: boolean
          cancelled_at?: string | null
          card_brand?: string | null
          card_exp_month?: number | null
          card_exp_year?: number | null
          card_last4?: string | null
          created_at?: string
          current_period_end?: string
          current_period_start?: string
          grace_until?: string | null
          id?: string
          next_billing_at?: string | null
          payment_method_id?: string | null
          plan_code?: string | null
          restaurant_id?: string
          status?: Database["public"]["Enums"]["subscription_status"]
          stripe_customer_id?: string | null
          stripe_monthly_amount?: number | null
          stripe_subscription_id?: string | null
          trial_ends_at?: string | null
          unit_price?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "subscriptions_plan_code_fkey"
            columns: ["plan_code"]
            isOneToOne: false
            referencedRelation: "billing_products"
            referencedColumns: ["code"]
          },
          {
            foreignKeyName: "subscriptions_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      support_tickets: {
        Row: {
          branch_id: string
          category: string
          created_at: string | null
          customer_id: string | null
          id: string
          message: string
          order_id: string | null
          photo_url: string | null
          resolution_notes: string | null
          resolved_at: string | null
          resolved_by: string | null
          status: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          category: string
          created_at?: string | null
          customer_id?: string | null
          id?: string
          message: string
          order_id?: string | null
          photo_url?: string | null
          resolution_notes?: string | null
          resolved_at?: string | null
          resolved_by?: string | null
          status?: string
        }
        Update: {
          branch_id?: string
          category?: string
          created_at?: string | null
          customer_id?: string | null
          id?: string
          message?: string
          order_id?: string | null
          photo_url?: string | null
          resolution_notes?: string | null
          resolved_at?: string | null
          resolved_by?: string | null
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "support_tickets_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "support_tickets_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "support_tickets_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      sync_jobs: {
        Row: {
          attempts: number
          created_at: string | null
          finished_at: string | null
          id: string
          integration_id: string
          kind: string
          last_error: string | null
          payload: Json | null
          result: Json | null
          scheduled_for: string | null
          started_at: string | null
          status: string
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          created_at?: string | null
          finished_at?: string | null
          id?: string
          integration_id: string
          kind: string
          last_error?: string | null
          payload?: Json | null
          result?: Json | null
          scheduled_for?: string | null
          started_at?: string | null
          status?: string
        }
        Update: {
          attempts?: number
          created_at?: string | null
          finished_at?: string | null
          id?: string
          integration_id?: string
          kind?: string
          last_error?: string | null
          payload?: Json | null
          result?: Json | null
          scheduled_for?: string | null
          started_at?: string | null
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "sync_jobs_integration_id_fkey"
            columns: ["integration_id"]
            isOneToOne: false
            referencedRelation: "integrations"
            referencedColumns: ["id"]
          },
        ]
      }
      table_session_participants: {
        Row: {
          is_host: boolean
          joined_at: string
          session_id: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          is_host?: boolean
          joined_at?: string
          session_id: string
          user_id: string
        }
        Update: {
          is_host?: boolean
          joined_at?: string
          session_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "table_session_participants_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "table_sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      table_sessions: {
        Row: {
          bill_requested_at: string | null
          branch_id: string
          closed_at: string | null
          closed_by_staff: string | null
          closed_by_user: string | null
          closed_reason: string | null
          created_at: string
          expires_at: string
          id: string
          last_activity_at: string
          notes: string | null
          opened_at: string
          opened_by_staff: string | null
          opened_by_user: string | null
          opened_via: string
          party_size: number | null
          session_code: string
          status: string
          table_id: string
        }
        ComputedFields: never
        Insert: {
          bill_requested_at?: string | null
          branch_id: string
          closed_at?: string | null
          closed_by_staff?: string | null
          closed_by_user?: string | null
          closed_reason?: string | null
          created_at?: string
          expires_at?: string
          id?: string
          last_activity_at?: string
          notes?: string | null
          opened_at?: string
          opened_by_staff?: string | null
          opened_by_user?: string | null
          opened_via?: string
          party_size?: number | null
          session_code?: string
          status?: string
          table_id: string
        }
        Update: {
          bill_requested_at?: string | null
          branch_id?: string
          closed_at?: string | null
          closed_by_staff?: string | null
          closed_by_user?: string | null
          closed_reason?: string | null
          created_at?: string
          expires_at?: string
          id?: string
          last_activity_at?: string
          notes?: string | null
          opened_at?: string
          opened_by_staff?: string | null
          opened_by_user?: string | null
          opened_via?: string
          party_size?: number | null
          session_code?: string
          status?: string
          table_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "table_sessions_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "table_sessions_closed_by_staff_fkey"
            columns: ["closed_by_staff"]
            isOneToOne: false
            referencedRelation: "staff_members"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "table_sessions_opened_by_staff_fkey"
            columns: ["opened_by_staff"]
            isOneToOne: false
            referencedRelation: "staff_members"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "table_sessions_table_id_fkey"
            columns: ["table_id"]
            isOneToOne: false
            referencedRelation: "tables"
            referencedColumns: ["id"]
          },
        ]
      }
      tables: {
        Row: {
          branch_id: string
          capacity: number | null
          created_at: string
          display_name: string | null
          id: string
          is_active: boolean
          pos_h: number | null
          pos_w: number | null
          pos_x: number | null
          pos_y: number | null
          qr_code_token: string
          shape: string | null
          sort_order: number
          status: string | null
          table_number: string
          table_type: string
          zone: string | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          capacity?: number | null
          created_at?: string
          display_name?: string | null
          id?: string
          is_active?: boolean
          pos_h?: number | null
          pos_w?: number | null
          pos_x?: number | null
          pos_y?: number | null
          qr_code_token?: string
          shape?: string | null
          sort_order?: number
          status?: string | null
          table_number: string
          table_type?: string
          zone?: string | null
        }
        Update: {
          branch_id?: string
          capacity?: number | null
          created_at?: string
          display_name?: string | null
          id?: string
          is_active?: boolean
          pos_h?: number | null
          pos_w?: number | null
          pos_x?: number | null
          pos_y?: number | null
          qr_code_token?: string
          shape?: string | null
          sort_order?: number
          status?: string | null
          table_number?: string
          table_type?: string
          zone?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "tables_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      tax_invoice_sequence: {
        Row: {
          branch_id: string
          next_value: number
          prefix: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          next_value?: number
          prefix?: string
          updated_at?: string
        }
        Update: {
          branch_id?: string
          next_value?: number
          prefix?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "tax_invoice_sequence_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: true
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      tax_invoices: {
        Row: {
          branch_id: string
          buyer_address: string | null
          buyer_email: string | null
          buyer_name: string
          buyer_tax_id: string | null
          canceled_at: string | null
          created_at: string
          created_by: string | null
          id: string
          invoice_number: string
          invoice_type: string
          issued_at: string | null
          line_items: NonNullable<Json>
          order_id: string
          pdf_url: string | null
          rd_response: Json | null
          rd_submitted_at: string | null
          status: string
          subtotal: number
          total: number
          updated_at: string
          vat_amount: number
          xml_payload: string | null
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          buyer_address?: string | null
          buyer_email?: string | null
          buyer_name: string
          buyer_tax_id?: string | null
          canceled_at?: string | null
          created_at?: string
          created_by?: string | null
          id?: string
          invoice_number: string
          invoice_type?: string
          issued_at?: string | null
          line_items?: NonNullable<Json>
          order_id: string
          pdf_url?: string | null
          rd_response?: Json | null
          rd_submitted_at?: string | null
          status?: string
          subtotal: number
          total: number
          updated_at?: string
          vat_amount?: number
          xml_payload?: string | null
        }
        Update: {
          branch_id?: string
          buyer_address?: string | null
          buyer_email?: string | null
          buyer_name?: string
          buyer_tax_id?: string | null
          canceled_at?: string | null
          created_at?: string
          created_by?: string | null
          id?: string
          invoice_number?: string
          invoice_type?: string
          issued_at?: string | null
          line_items?: NonNullable<Json>
          order_id?: string
          pdf_url?: string | null
          rd_response?: Json | null
          rd_submitted_at?: string | null
          status?: string
          subtotal?: number
          total?: number
          updated_at?: string
          vat_amount?: number
          xml_payload?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "tax_invoices_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tax_invoices_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      waste_log: {
        Row: {
          branch_id: string
          created_at: string | null
          created_by: string | null
          id: string
          menu_item_id: string
          notes: string | null
          quantity: number
          reason: string
        }
        ComputedFields: never
        Insert: {
          branch_id: string
          created_at?: string | null
          created_by?: string | null
          id?: string
          menu_item_id: string
          notes?: string | null
          quantity: number
          reason: string
        }
        Update: {
          branch_id?: string
          created_at?: string | null
          created_by?: string | null
          id?: string
          menu_item_id?: string
          notes?: string | null
          quantity?: number
          reason?: string
        }
        Relationships: [
          {
            foreignKeyName: "waste_log_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "waste_log_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "waste_log_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "v_low_stock_items"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      delivery_customer_tracking: {
        Row: {
          accepted_at: string | null
          arriving_at: string | null
          assigned_at: string | null
          batch_seq: number | null
          current_eta_min: number | null
          delivered_at: string | null
          distance_km: number | null
          driver_id: string | null
          driver_lat: number | null
          driver_lng: number | null
          driver_location_updated_at: string | null
          dropoff_lat: number | null
          dropoff_lng: number | null
          estimated_duration_min: number | null
          id: string | null
          order_id: string | null
          picked_up_at: string | null
          status: Database["public"]["Enums"]["delivery_status"] | null
        }
        ComputedFields: never
        Insert: {
          accepted_at?: string | null
          arriving_at?: never
          assigned_at?: string | null
          batch_seq?: number | null
          current_eta_min?: never
          delivered_at?: string | null
          distance_km?: number | null
          driver_id?: string | null
          driver_lat?: never
          driver_lng?: never
          driver_location_updated_at?: never
          dropoff_lat?: number | null
          dropoff_lng?: number | null
          estimated_duration_min?: number | null
          id?: string | null
          order_id?: string | null
          picked_up_at?: string | null
          status?: Database["public"]["Enums"]["delivery_status"] | null
        }
        Update: {
          accepted_at?: string | null
          arriving_at?: never
          assigned_at?: string | null
          batch_seq?: number | null
          current_eta_min?: never
          delivered_at?: string | null
          distance_km?: number | null
          driver_id?: string | null
          driver_lat?: never
          driver_lng?: never
          driver_location_updated_at?: never
          dropoff_lat?: number | null
          dropoff_lng?: number | null
          estimated_duration_min?: number | null
          id?: string | null
          order_id?: string | null
          picked_up_at?: string | null
          status?: Database["public"]["Enums"]["delivery_status"] | null
        }
        Relationships: [
          {
            foreignKeyName: "deliveries_driver_id_fkey"
            columns: ["driver_id"]
            isOneToOne: false
            referencedRelation: "drivers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "deliveries_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      v_active_combos: {
        Row: {
          branch_id: string | null
          created_at: string | null
          description: string | null
          display_order: number | null
          id: string | null
          image_url: string | null
          is_active: boolean | null
          is_available: boolean | null
          items: Json | null
          name: string | null
          total_price: number | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "combo_sets_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
      v_low_stock_items: {
        Row: {
          branch_id: string | null
          id: string | null
          image_url: string | null
          is_86: boolean | null
          is_active: boolean | null
          is_low_stock: boolean | null
          is_sold_out: boolean | null
          low_stock_threshold: number | null
          name: string | null
          price: number | null
          sold_out_until: string | null
          stock_quantity: number | null
          track_stock: boolean | null
        }
        ComputedFields: never
        Insert: {
          branch_id?: string | null
          id?: string | null
          image_url?: string | null
          is_86?: never
          is_active?: boolean | null
          is_low_stock?: never
          is_sold_out?: never
          low_stock_threshold?: number | null
          name?: string | null
          price?: number | null
          sold_out_until?: string | null
          stock_quantity?: number | null
          track_stock?: boolean | null
        }
        Update: {
          branch_id?: string | null
          id?: string | null
          image_url?: string | null
          is_86?: never
          is_active?: boolean | null
          is_low_stock?: never
          is_sold_out?: never
          low_stock_threshold?: number | null
          name?: string | null
          price?: number | null
          sold_out_until?: string | null
          stock_quantity?: number | null
          track_stock?: boolean | null
        }
        Relationships: [
          {
            foreignKeyName: "menu_items_branch_id_fkey"
            columns: ["branch_id"]
            isOneToOne: false
            referencedRelation: "branches"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Functions: {
      accept_dispatch: { Args: { p_delivery_id: string }; Returns: undefined }
      accept_staff_invite: { Args: { p_staff_id: string }; Returns: Json }
      add_my_favorites: {
        Args: { p_branch_id: string; p_item_ids: string[] }
        Returns: number
      }
      adjust_loyalty_points: {
        Args: {
          p_branch_id: string
          p_customer_id: string
          p_delta: number
          p_reason: string
        }
        Returns: Json
      }
      adjust_meal_credit: {
        Args: {
          p_amount: number
          p_customer_id: string
          p_expires_at?: string
          p_note: string
        }
        Returns: undefined
      }
      admin_edit_order_notes: {
        Args: { p_notes: string; p_order_id: string }
        Returns: {
          awaiting_payment: boolean
          branch_id: string
          cancellation_reason: string | null
          channel: Database["public"]["Enums"]["order_channel"]
          completed_at: string | null
          confirmed_at: string | null
          corporate_account_id: string | null
          corporate_amount: number
          created_at: string
          customer_id: string | null
          customer_name: string | null
          customer_notes: string | null
          customer_phone: string | null
          delivery_address: Json | null
          delivery_fee: number
          device_id: string | null
          discount_amount: number
          group_order_id: string | null
          group_round_id: string | null
          held: boolean
          id: string
          kitchen_notes: string | null
          marketing_link_id: string | null
          meal_credit_amount: number
          order_number: string
          payment_plan: string | null
          prep_minutes: number | null
          promo_code: string | null
          promo_discount: number
          schedule_window_minutes: number | null
          scheduled_for: string | null
          service_charge: number
          service_fee: number
          session_id: string | null
          session_seq: number | null
          source: string
          staff_id: string | null
          status: Database["public"]["Enums"]["order_status"]
          status_history: NonNullable<Json>
          subtotal: number
          table_id: string | null
          tax_amount: number
          tip_amount: number
          total: number
        }
        SetofOptions: {
          from: "*"
          to: "orders"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      advance_self_delivery: {
        Args: { p_delivery_id: string; p_to: string }
        Returns: undefined
      }
      attach_driver_payout_slip: {
        Args: { p_path: string; p_withdrawal_id: string }
        Returns: Json
      }
      billing_branch_context: { Args: { p_branch_id: string }; Returns: Json }
      billing_cancel_expired_checkout: {
        Args: { p_request_id: string; p_session_id: string }
        Returns: Json
      }
      billing_cancel_stripe_request: {
        Args: { p_reason: string; p_request_id: string }
        Returns: undefined
      }
      billing_checkout_context: {
        Args: { p_request_id: string }
        Returns: Json
      }
      billing_log_event: {
        Args: {
          p_level?: string
          p_note?: string
          p_payload?: Json
          p_restaurant_id?: string
          p_type: string
        }
        Returns: undefined
      }
      billing_mark_change_started: {
        Args: { p_request_id: string }
        Returns: undefined
      }
      billing_mark_invoice_refunded: {
        Args: { p_invoice_id: string }
        Returns: Json
      }
      billing_mark_request_stripe: {
        Args: {
          p_checkout_session_id: string
          p_invoice_id: string
          p_invoice_url?: string
          p_request_id: string
        }
        Returns: undefined
      }
      billing_record_stripe_invoice: {
        Args: { p_invoice: Json; p_paid_through: string }
        Returns: Json
      }
      billing_record_stripe_invoice_failed: {
        Args: { p_invoice: Json }
        Returns: Json
      }
      billing_request_for_invoice: {
        Args: { p_invoice_id: string }
        Returns: string
      }
      billing_set_package: {
        Args: {
          p_branch_seats?: number
          p_delivery_branch_ids?: string[]
          p_period_end?: string
          p_plan_code: string
          p_restaurant_id: string
          p_status?: string
        }
        Returns: Json
      }
      billing_set_stripe_customer: {
        Args: { p_customer_id: string; p_restaurant_id: string }
        Returns: undefined
      }
      billing_settings_merge: {
        Args: { p_patch: Json; p_updated_by?: string }
        Returns: Json
      }
      billing_settle_stripe_request: {
        Args: {
          p_card: Json
          p_invoice_id: string
          p_items: Json
          p_monthly_amount?: number
          p_paid_through: string
          p_request_id: string
          p_stripe_customer_id: string
          p_stripe_subscription_id: string
        }
        Returns: Json
      }
      billing_start_trial: { Args: { p_restaurant_id: string }; Returns: Json }
      billing_stripe_enabled: {
        Args: Record<PropertyKey, never>
        Returns: boolean
      }
      billing_subscription_is_current: {
        Args: { p_stripe_subscription_id: string }
        Returns: boolean
      }
      billing_sync_stripe_status: {
        Args: {
          p_cancel_at: string
          p_cancel_at_period_end: boolean
          p_card: Json
          p_monthly_amount?: number
          p_next_billing_at: string
          p_status: string
          p_stripe_subscription_id: string
        }
        Returns: Json
      }
      branch_rider_names: {
        Args: { p_branch_id: string; p_driver_ids?: string[] }
        Returns: {
          driver_id: string
          full_name: string
        }[]
      }
      branch_schedule_policy: { Args: { p_branch_id: string }; Returns: Json }
      broadcast_franchise_menu: {
        Args: { p_source_branch_id: string; p_target_branch_ids: string[] }
        Returns: Json
      }
      can_read_thread: { Args: { p_assignment_id: string }; Returns: boolean }
      cancel_catering_quote: {
        Args: { p_quote_id: string; p_reason: string }
        Returns: Json
      }
      cancel_my_catering_quote: {
        Args: { p_quote_id: string; p_reason: string }
        Returns: Json
      }
      cancel_order: {
        Args: { p_order_id: string; p_reason?: string }
        Returns: Json
      }
      cancel_staff_invite: { Args: { p_staff_id: string }; Returns: Json }
      cancel_unpaid_group_round: {
        Args: { p_round_id: string }
        Returns: string
      }
      catering_accept: {
        Args: {
          p_head: Json
          p_installments: Json
          p_lines: Json
          p_quote_id: string
          p_schedule: Json
          p_tip: number
          p_user: string
        }
        Returns: Json
      }
      catering_accept_context: {
        Args: { p_quote_id: string; p_version: number }
        Returns: Json
      }
      catering_create_request: {
        Args: {
          p_branch_id: string
          p_event: Json
          p_instant: boolean
          p_lines: Json
          p_totals: Json
          p_user: string
        }
        Returns: Json
      }
      catering_pay_context: { Args: { p_quote_id: string }; Returns: Json }
      catering_refund_done: { Args: { p_quote_id: string }; Returns: undefined }
      catering_request_context: { Args: { p_branch_id: string }; Returns: Json }
      catering_setup: { Args: { p_branch_id: string }; Returns: Json }
      catering_staff_context: { Args: { p_quote_id: string }; Returns: Json }
      check_gift_card: {
        Args: { p_branch_id?: string; p_code: string }
        Returns: Json
      }
      check_plan_limit: {
        Args: { p_limit_key: string; p_restaurant_id: string }
        Returns: Json
      }
      check_public_slug: {
        Args: { p_branch_id: string; p_slug: string }
        Returns: Json
      }
      check_rate_limit: {
        Args: {
          p_bucket_key: string
          p_max_count: number
          p_window_seconds: number
        }
        Returns: Json
      }
      claim_batch_sibling: { Args: { p_delivery_id: string }; Returns: Json }
      claim_group_round_submit: { Args: { p_round_id: string }; Returns: Json }
      clock_in: {
        Args: { p_branch_id: string; p_shift_role?: string }
        Returns: string
      }
      clock_out: { Args: { p_shift_id?: string }; Returns: string }
      close_table_session: {
        Args: { p_note?: string; p_reason?: string; p_session_id: string }
        Returns: undefined
      }
      confirm_link_click: { Args: { p_click_id: string }; Returns: undefined }
      confirm_payment_proof: {
        Args: { p_order_id: string }
        Returns: undefined
      }
      copy_branch_setup: {
        Args: {
          p_copy_hours: boolean
          p_copy_look?: boolean
          p_copy_loyalty?: boolean
          p_copy_menu: boolean
          p_copy_settings: boolean
          p_source_branch_id: string
          p_target_branch_id: string
        }
        Returns: Json
      }
      corporate_accept_invite: { Args: { p_token: string }; Returns: Json }
      corporate_admin_account: {
        Args: { p_account_id: string; p_branch_id: string }
        Returns: Json
      }
      corporate_admin_list: { Args: { p_branch_id: string }; Returns: Json }
      corporate_admin_save: {
        Args: { p_action: string; p_args: Json; p_branch_id: string }
        Returns: Json
      }
      corporate_apply_tick: { Args: { p_plan: Json }; Returns: Json }
      corporate_bill_order: {
        Args: { p_ctx: Json; p_order_id: string }
        Returns: string
      }
      corporate_checkout_context: {
        Args: { p_branch_id: string }
        Returns: Json
      }
      corporate_invoice_pay_prepare: {
        Args: { p_token: string }
        Returns: Json
      }
      corporate_invoice_view: { Args: { p_token: string }; Returns: Json }
      corporate_issue_invoice: {
        Args: {
          p_account_id: string
          p_branch_id: string
          p_due_date: string
          p_period_end: string
        }
        Returns: string
      }
      corporate_order_context: {
        Args: {
          p_account_id: string
          p_branch_id: string
          p_department_id?: string
          p_kind: string
          p_office_id?: string
          p_service_at?: string
          p_user_id: string
        }
        Returns: Json
      }
      corporate_pay_installment: {
        Args: { p_ctx: Json; p_installment_id: string }
        Returns: string
      }
      corporate_portal: {
        Args: { p_account_id: string; p_month?: string }
        Returns: Json
      }
      corporate_portal_manage: {
        Args: { p_account_id: string; p_action: string; p_args?: Json }
        Returns: Json
      }
      corporate_report: {
        Args: {
          p_all_branches?: boolean
          p_branch_id: string
          p_from: string
          p_to: string
        }
        Returns: Json
      }
      corporate_tick_context: {
        Args: Record<PropertyKey, never>
        Returns: Json
      }
      courier_claim: {
        Args: { p_delivery_id?: string; p_limit?: number; p_reason?: string }
        Returns: Json[]
      }
      courier_release_to_own: { Args: { p_delivery_id: string }; Returns: Json }
      create_branch: {
        Args: {
          p_address?: string
          p_brand_id?: string
          p_lat?: number
          p_lng?: number
          p_name: string
          p_restaurant_id: string
          p_sales_tax_rate?: number
          p_slug: string
          p_timezone?: string
        }
        Returns: Json
      }
      create_group_order: {
        Args: { p_branch_id: string; p_group: Json }
        Returns: Json
      }
      create_restaurant_with_branch: {
        Args: {
          p_branch_address?: string
          p_branch_name: string
          p_branch_slug: string
          p_lat?: number
          p_lng?: number
          p_restaurant_name: string
          p_restaurant_slug: string
          p_theme?: Json
          p_timezone?: string
        }
        Returns: Json
      }
      custom_access_token_hook: { Args: { event: Json }; Returns: Json }
      customize_item_modifier_group: {
        Args: { p_group_id: string; p_menu_item_id: string }
        Returns: Json
      }
      decide_billing_request: {
        Args: { p_approve: boolean; p_id: string; p_note?: string }
        Returns: Json
      }
      decide_payment_proof: {
        Args: { p_approve: boolean; p_note?: string; p_payment_id: string }
        Returns: undefined
      }
      decline_catering_quote: {
        Args: { p_quote_id: string }
        Returns: undefined
      }
      delete_kitchen_station: {
        Args: { p_clear?: boolean; p_move_to?: string; p_station_id: string }
        Returns: number
      }
      delete_menu_category: {
        Args: { p_category_id: string; p_move_items_to?: string }
        Returns: Json
      }
      delete_my_account: { Args: Record<PropertyKey, never>; Returns: Json }
      delete_removed_staff_member: {
        Args: { p_staff_id: string }
        Returns: Json
      }
      delivery_thread_history: {
        Args: { p_delivery_id: string }
        Returns: {
          assignment_id: string
          driver_id: string
          driver_name: string
          end_kind: string
          end_reason: string
          ended_at: string
          message_count: number
          offered_at: string
          seq: number
          status: string
        }[]
      }
      discard_menu_import: { Args: { p_job_id: string }; Returns: undefined }
      dispatch_candidate_diagnostics: {
        Args: { p_branch_id: string; p_radius_km?: number }
        Returns: Json
      }
      draft_insight_action: { Args: { p_action_id: string }; Returns: Json }
      driver_1099_summary: {
        Args: { p_driver_id: string; p_year: number }
        Returns: Json
      }
      driver_cancel_delivery: {
        Args: { p_delivery_id: string; p_reason?: string }
        Returns: undefined
      }
      driver_job_history: {
        Args: { p_limit?: number; p_since?: string }
        Returns: {
          accepted_at: string
          assignment_id: string
          branch_id: string
          branch_name: string
          delivery_id: string
          earned: number
          end_kind: string
          end_reason: string
          ended_at: string
          ledger_status: string
          offered_at: string
          order_number: string
          restaurant_name: string
          status: string
        }[]
      }
      driver_reapply_to_branch: { Args: { p_branch_id: string }; Returns: Json }
      driver_set_all_branches_online: {
        Args: { p_online: boolean }
        Returns: Json
      }
      driver_set_branch_online: {
        Args: { p_branch_id: string; p_online: boolean }
        Returns: Json
      }
      duplicate_catering_quote: {
        Args: { p_event_at: string; p_quote_id: string }
        Returns: string
      }
      duplicate_menu_category: {
        Args: { p_category_id: string }
        Returns: string
      }
      duplicate_menu_item: { Args: { p_item_id: string }; Returns: string }
      enqueue_sync_job: {
        Args: { p_integration_id: string; p_kind: string; p_payload?: Json }
        Returns: string
      }
      export_my_data: { Args: Record<PropertyKey, never>; Returns: Json }
      fail_delivery: {
        Args: { p_delivery_id: string; p_photo_url?: string; p_reason: string }
        Returns: undefined
      }
      find_branch_customer_by_phone: {
        Args: { p_branch_id: string; p_phone: string }
        Returns: string
      }
      find_dispatch_candidates: {
        Args: {
          p_branch_id: string
          p_exclude?: string[]
          p_radius_km?: number
        }
        Returns: {
          distance_km: number
          driver_id: string
          score: number
        }[]
      }
      finish_group_round_submit: {
        Args: {
          p_error: string
          p_locked_at?: string
          p_order_id: string
          p_round_id: string
        }
        Returns: string
      }
      forecast_orders: { Args: { p_branch_id: string }; Returns: Json }
      get_billing_overview: { Args: { p_restaurant_id: string }; Returns: Json }
      get_branch_courier_report: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: Json
      }
      get_branch_customers_report: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: Json
      }
      get_branch_delivery_report: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: Json
      }
      get_branch_entitlements: { Args: { p_branch_id: string }; Returns: Json }
      get_branch_links_report: {
        Args: { p_branch_id: string; p_from?: string; p_to?: string }
        Returns: Json
      }
      get_branch_menu_report: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: Json
      }
      get_branch_orders_report: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: Json
      }
      get_branch_payments_report: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: Json
      }
      get_branch_payout_summary: {
        Args: { p_branch_id: string; p_weeks?: number }
        Returns: {
          accrued_total: number
          base_total: number
          delivery_count: number
          distance_total: number
          driver_id: string
          driver_name: string
          grand_total: number
          paid_total: number
          payout_period_end: string
          payout_period_start: string
          tip_total: number
        }[]
      }
      get_branch_production: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: Json
      }
      get_branch_reports: {
        Args: { p_branch_id: string; p_days?: number }
        Returns: Json
      }
      get_branch_reviews: {
        Args: { p_branch_id: string; p_limit?: number }
        Returns: Json
      }
      get_branch_sales_report: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: Json
      }
      get_catering_board: {
        Args: {
          p_branch_id: string
          p_from: string
          p_status?: string
          p_to: string
        }
        Returns: Json
      }
      get_catering_quote: { Args: { p_quote_id: string }; Returns: Json }
      get_cohort_retention: {
        Args: { p_branch_id: string; p_weeks?: number }
        Returns: Json
      }
      get_customer_map: {
        Args: {
          p_branch_id: string
          p_from: string
          p_min_orders?: number
          p_min_spend?: number
          p_segment?: string
          p_to: string
        }
        Returns: Json
      }
      get_customer_zone: {
        Args: {
          p_branch_id: string
          p_export?: boolean
          p_from: string
          p_min_orders: number
          p_min_spend: number
          p_segment: string
          p_to: string
          p_zip?: string
          p_zone_q?: number
          p_zone_r?: number
        }
        Returns: Json
      }
      get_delivery_driver_contact: {
        Args: { p_delivery_id: string }
        Returns: string
      }
      get_driver_order: { Args: { p_delivery_id: string }; Returns: Json }
      get_effective_prices: {
        Args: { p_branch_id: string }
        Returns: {
          discount_label: string
          effective_price: number
          list_price: number
          menu_item_id: string
        }[]
      }
      get_entitlements: { Args: { p_restaurant_id: string }; Returns: Json }
      get_group_order: {
        Args: { p_participant_token?: string; p_share_token: string }
        Returns: Json
      }
      get_group_roster: { Args: { p_group_id: string }; Returns: Json }
      get_happy_hours_for_menu: {
        Args: { p_branch_id: string }
        Returns: {
          applies_to_category_ids: string[]
          applies_to_item_ids: string[]
          days_of_week: number[]
          discount_type: string
          discount_value: number
          end_time: string
          id: string
          is_live: boolean
          name: string
          start_time: string
        }[]
      }
      get_item_favorite_counts: {
        Args: { p_branch_id: string }
        Returns: {
          favorites: number
          menu_item_id: string
          name: string
        }[]
      }
      get_latest_billing_decision: {
        Args: { p_restaurant_id: string }
        Returns: Json
      }
      get_loyalty_balance: {
        Args: { p_branch_id: string }
        Returns: {
          lifetime_earned: number
          lifetime_spent: number
          points_balance: number
          scope: string
          tier: string
        }[]
      }
      get_meal_plan_days: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: Json
      }
      get_meal_plan_payments: {
        Args: { p_customer_id?: string; p_subscription_id: string }
        Returns: Json
      }
      get_meal_subscribers: {
        Args: {
          p_branch_id: string
          p_limit?: number
          p_offset?: number
          p_search: string
          p_status: string
        }
        Returns: Json
      }
      get_my_catering_quote: {
        Args: { p_quote_id: string; p_version?: number }
        Returns: Json
      }
      get_my_driver_stats: { Args: { p_days?: number }; Returns: Json }
      get_my_favorites: {
        Args: { p_branch_id: string }
        Returns: {
          favorited_at: string
          menu_item_id: string
          needs_choices: boolean
        }[]
      }
      get_my_group_orders: { Args: { p_branch_id: string }; Returns: Json }
      get_my_meal_subscription: {
        Args: { p_subscription_id: string }
        Returns: Json
      }
      get_my_menu_shortcuts: {
        Args: {
          p_branch_id: string
          p_limit?: number
          p_merge_favorites?: string[]
        }
        Returns: Json
      }
      get_my_plan_status: { Args: { p_restaurant_id: string }; Returns: Json }
      get_my_top_items: {
        Args: { p_branch_id: string; p_limit?: number }
        Returns: {
          last_ordered: string
          menu_item_id: string
          order_count: number
        }[]
      }
      get_or_create_my_customer: {
        Args: { p_branch_id: string }
        Returns: string
      }
      get_or_create_my_referral_code: {
        Args: Record<PropertyKey, never>
        Returns: string
      }
      get_pending_billing_request: {
        Args: { p_restaurant_id: string }
        Returns: Json
      }
      get_platform_settings: { Args: Record<PropertyKey, never>; Returns: Json }
      get_restaurant_reports: {
        Args: { p_months?: number; p_restaurant_id: string }
        Returns: Json
      }
      get_sales_tax_report: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: Json
      }
      get_staff_invite: { Args: { p_staff_id: string }; Returns: Json }
      get_table_session_bill: { Args: { p_session_id: string }; Returns: Json }
      get_top_customers_ltv: {
        Args: { p_branch_id: string; p_limit?: number }
        Returns: {
          avg_order_value: number
          customer_id: string
          full_name: string
          last_order_at: string
          loyalty_tier: string
          total_orders: number
          total_spent: number
        }[]
      }
      group_lines_context: {
        Args: {
          p_group_id: string
          p_participant_id: string
          p_participant_token: string
          p_round_id: string
          p_share_token: string
        }
        Returns: Json
      }
      group_order_setup: { Args: { p_branch_id: string }; Returns: Json }
      group_rounds_due: { Args: Record<PropertyKey, never>; Returns: string[] }
      import_menu_batch: {
        Args: { p_job_id: string; p_plan: Json; p_publish: boolean }
        Returns: Json
      }
      increment_driver_reject_streak: {
        Args: { p_driver_id: string }
        Returns: undefined
      }
      insights_ask_again: { Args: { p_report_id: string }; Returns: Json }
      insights_claim: { Args: { p_limit?: number }; Returns: Json }
      insights_complete: {
        Args: { p_report_id: string; p_result: Json }
        Returns: Json
      }
      installment_mark_sent: {
        Args: { p_installment_id: string }
        Returns: undefined
      }
      integration_secret_drop: { Args: { p_prefix: string }; Returns: number }
      integration_secret_get: { Args: { p_name: string }; Returns: string }
      integration_secret_put: {
        Args: { p_name: string; p_secret: string }
        Returns: undefined
      }
      invite_lookup_auth_user: {
        Args: { p_email: string }
        Returns: {
          has_other_sign_in: boolean
          id: string
          invited_at: string
          password_set: boolean
        }[]
      }
      is_branch_open: {
        Args: { p_at?: string; p_branch_id: string }
        Returns: boolean
      }
      is_branch_open_for: {
        Args: { p_at?: string; p_branch_id: string; p_channel: string }
        Returns: boolean
      }
      is_delivery_available: {
        Args: { p_at?: string; p_branch_id: string }
        Returns: boolean
      }
      is_delivery_participant: {
        Args: { p_delivery_id: string }
        Returns: boolean
      }
      is_pickup_available: {
        Args: { p_at?: string; p_branch_id: string }
        Returns: boolean
      }
      is_platform_admin: { Args: Record<PropertyKey, never>; Returns: boolean }
      is_schedule_window_open: {
        Args: { p_at?: string; p_branch_id: string }
        Returns: boolean
      }
      issue_birthday_rewards: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      issue_gift_card: {
        Args: {
          p_amount: number
          p_branch_id: string
          p_message?: string
          p_recipient_email?: string
          p_recipient_name?: string
        }
        Returns: {
          code: string
          id: string
        }[]
      }
      issue_tax_invoice: {
        Args: {
          p_buyer_address?: string
          p_buyer_email?: string
          p_buyer_name?: string
          p_buyer_tax_id?: string
          p_invoice_type?: string
          p_order_id: string
        }
        Returns: {
          branch_id: string
          buyer_address: string | null
          buyer_email: string | null
          buyer_name: string
          buyer_tax_id: string | null
          canceled_at: string | null
          created_at: string
          created_by: string | null
          id: string
          invoice_number: string
          invoice_type: string
          issued_at: string | null
          line_items: NonNullable<Json>
          order_id: string
          pdf_url: string | null
          rd_response: Json | null
          rd_submitted_at: string | null
          status: string
          subtotal: number
          total: number
          updated_at: string
          vat_amount: number
          xml_payload: string | null
        }
        SetofOptions: {
          from: "*"
          to: "tax_invoices"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      item_is_available_now: {
        Args: { p_branch_id: string; p_menu_item_id: string }
        Returns: boolean
      }
      join_group_order: {
        Args: {
          p_drop_point?: string
          p_email?: string
          p_language?: string
          p_name: string
          p_participant_token?: string
          p_share_token: string
        }
        Returns: Json
      }
      join_table_session: {
        Args: { p_code?: string; p_token: string }
        Returns: Json
      }
      lift_driver_cooldown: {
        Args: { p_branch_id: string; p_driver_id: string; p_note?: string }
        Returns: string
      }
      list_billing_requests: { Args: { p_status?: string }; Returns: Json }
      list_branch_riders: {
        Args: { p_branch_id: string }
        Returns: {
          active_delivery_id: string
          battery_level: number
          cooldown_until: string
          cooling_down: boolean
          driver_id: string
          full_name: string
          kyc_verified: boolean
          lat: number
          lng: number
          location_updated_at: string
          online: boolean
          phone: string
          vehicle_type: string
        }[]
      }
      list_loyalty_rewards: {
        Args: { p_branch_id: string }
        Returns: {
          description: string
          id: string
          kind: string
          max_discount: number
          menu_item_id: string
          menu_item_image_url: string
          menu_item_name: string
          menu_item_price: number
          min_subtotal: number
          name: string
          points_cost: number
          value: number
        }[]
      }
      list_meal_plans_admin: { Args: { p_branch_id: string }; Returns: Json }
      list_my_catering_quotes: { Args: { p_branch_id: string }; Returns: Json }
      list_my_loyalty_transactions: {
        Args: { p_branch_id: string; p_limit?: number }
        Returns: {
          balance_after: number
          branch_id: string
          created_at: string
          customer_id: string
          description: string | null
          expires_at: string | null
          id: string
          points: number
          reference_id: string | null
          reference_type: string | null
          restaurant_id: string
          type: string
        }[]
        SetofOptions: {
          from: "*"
          to: "loyalty_transactions"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      list_my_meal_subscriptions: {
        Args: { p_branch_id: string }
        Returns: Json
      }
      list_restaurant_subscriptions: {
        Args: Record<PropertyKey, never>
        Returns: Json
      }
      loyalty_debit_for_order: {
        Args: {
          p_branch_id: string
          p_customer_id: string
          p_description: string
          p_order_id: string
          p_points: number
        }
        Returns: number
      }
      loyalty_program: { Args: { p_branch_id: string }; Returns: Json }
      loyalty_settings_for: { Args: { p_branch_id: string }; Returns: Json }
      manage_group_order: {
        Args: { p_action: string; p_args?: Json; p_group_id: string }
        Returns: Json
      }
      mark_delivery_arriving: {
        Args: { p_delivery_id: string }
        Returns: undefined
      }
      mark_driver_payout_paid: {
        Args: {
          p_branch_id: string
          p_driver_id: string
          p_period_start: string
          p_reference?: string
        }
        Returns: Json
      }
      mark_messages_read: {
        Args: { p_delivery_id: string }
        Returns: undefined
      }
      mark_thread_read: {
        Args: { p_assignment_id: string }
        Returns: undefined
      }
      meal_credit_available_for: {
        Args: { p_customer_id: string }
        Returns: number
      }
      meal_credit_liability: {
        Args: { p_as_of?: string; p_branch_id: string }
        Returns: Json
      }
      meal_day_move: {
        Args: { p_date: string; p_day_id: string }
        Returns: undefined
      }
      meal_day_pick: {
        Args: { p_day_id: string; p_items: string[] }
        Returns: undefined
      }
      meal_day_skip: {
        Args: { p_day_id: string; p_mode: string }
        Returns: Json
      }
      meal_plan_auto_renew: {
        Args: {
          p_consent_version: string
          p_on: boolean
          p_subscription_id: string
        }
        Returns: undefined
      }
      meal_plan_buy_context: {
        Args: { p_address_id: string; p_plan_id: string }
        Returns: Json
      }
      meal_plan_cancel: {
        Args: { p_mode: string; p_subscription_id: string }
        Returns: Json
      }
      meal_plan_create_subscription: {
        Args: {
          p_address: Json
          p_auto_renew: boolean
          p_consent: string
          p_customer: string
          p_delivery_fee: number
          p_installments: Json
          p_members: Json
          p_plan_id: string
          p_schedule: Json
          p_term: Json
          p_user: string
        }
        Returns: Json
      }
      meal_plan_pause: { Args: { p_subscription_id: string }; Returns: number }
      meal_plan_pay_context: {
        Args: { p_subscription_id: string }
        Returns: Json
      }
      meal_plan_renew: {
        Args: {
          p_installments: Json
          p_schedule: Json
          p_subscription_id: string
          p_user: string
        }
        Returns: Json
      }
      meal_plan_resume: { Args: { p_subscription_id: string }; Returns: number }
      meal_plans_setup: { Args: { p_branch_id: string }; Returns: Json }
      menu_import_claim_unit: {
        Args: { p_idx: number; p_job_id: string }
        Returns: Json
      }
      menu_import_usage: { Args: { p_branch_id: string }; Returns: Json }
      my_capabilities: { Args: { p_branch_id: string }; Returns: string[] }
      my_meal_credit: { Args: { p_branch_id: string }; Returns: Json }
      my_meal_credit_available: {
        Args: { p_branch_id: string }
        Returns: number
      }
      my_open_shift: { Args: { p_branch_id: string }; Returns: Json }
      my_pending_staff_invite: {
        Args: Record<PropertyKey, never>
        Returns: string
      }
      next_order_number: { Args: { p_branch_id: string }; Returns: string }
      open_table_session: {
        Args: { p_party_size?: number; p_table_id: string }
        Returns: string
      }
      patch_branch_settings: {
        Args: { p_branch_id: string; p_patch: Json }
        Returns: Json
      }
      pay_driver_withdrawal: {
        Args: { p_reference?: string; p_withdrawal_id: string }
        Returns: Json
      }
      pay_link_open_payment: {
        Args: { p_link_id: string; p_payer: Json }
        Returns: Json
      }
      payments_claim_installments: {
        Args: { p_limit: number }
        Returns: {
          amount: number
          attempts: number
          blocks_release: boolean
          branch_id: string
          collect: string
          created_at: string
          due_at: string
          id: string
          kind: string
          last_error: string | null
          next_attempt_at: string
          paid_at: string | null
          payment_id: string | null
          schedule_id: string
          seq: number
          status: string
          updated_at: string
        }[]
        SetofOptions: {
          from: "*"
          to: "payment_installments"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      payments_create_schedule: {
        Args: { p_installments: Json; p_schedule: Json }
        Returns: string
      }
      payments_lock_split: {
        Args: { p_link?: Json; p_order_id: string; p_plan: Json }
        Returns: Json
      }
      platform_ai_costs: { Args: { p_months?: number }; Returns: Json }
      platform_billing_events: {
        Args: { p_limit?: number; p_restaurant_id?: string }
        Returns: Json[]
      }
      platform_create_discount_code: {
        Args: { p: Json }
        Returns: {
          applies_to_monthly: boolean
          code: string
          created_at: string
          created_by: string | null
          description: string | null
          ends_at: string | null
          id: string
          is_active: boolean
          kind: string
          max_redemptions: number | null
          monthly_months: number | null
          per_restaurant_limit: number
          product_codes: string[]
          redemption_count: number
          starts_at: string
          updated_at: string
          value: number
        }
        SetofOptions: {
          from: "*"
          to: "billing_discount_codes"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      platform_financial_summary: {
        Args: Record<PropertyKey, never>
        Returns: Json
      }
      platform_health: { Args: Record<PropertyKey, never>; Returns: Json }
      platform_list_discount_codes: {
        Args: Record<PropertyKey, never>
        Returns: {
          applies_to_monthly: boolean
          code: string
          created_at: string
          created_by: string | null
          description: string | null
          ends_at: string | null
          id: string
          is_active: boolean
          kind: string
          max_redemptions: number | null
          monthly_months: number | null
          per_restaurant_limit: number
          product_codes: string[]
          redemption_count: number
          starts_at: string
          updated_at: string
          value: number
        }[]
        SetofOptions: {
          from: "*"
          to: "billing_discount_codes"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      platform_list_discount_redemptions: {
        Args: { p_code_id: string }
        Returns: Json
      }
      platform_ops_summary: { Args: Record<PropertyKey, never>; Returns: Json }
      platform_set_feature_override: {
        Args: { p_feature: string; p_restaurant_id: string; p_state: string }
        Returns: Json
      }
      platform_update_discount_code: {
        Args: { p: Json; p_id: string }
        Returns: {
          applies_to_monthly: boolean
          code: string
          created_at: string
          created_by: string | null
          description: string | null
          ends_at: string | null
          id: string
          is_active: boolean
          kind: string
          max_redemptions: number | null
          monthly_months: number | null
          per_restaurant_limit: number
          product_codes: string[]
          redemption_count: number
          starts_at: string
          updated_at: string
          value: number
        }
        SetofOptions: {
          from: "*"
          to: "billing_discount_codes"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      progress_delivery: {
        Args: {
          p_delivery_id: string
          p_next: Database["public"]["Enums"]["delivery_status"]
        }
        Returns: undefined
      }
      provision_customer_for_branch: {
        Args: { p_branch_id: string }
        Returns: string
      }
      quote_delivery: {
        Args: { p_branch_id: string; p_lat: number; p_lng: number }
        Returns: Json
      }
      recall_order: { Args: { p_order_id: string }; Returns: undefined }
      recommendations_for_item: {
        Args: { p_limit?: number; p_menu_item_id: string }
        Returns: {
          co_count: number
          image_url: string
          item_name: string
          menu_item_id: string
          price: number
        }[]
      }
      recompute_loyalty_tiers: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      record_arrival_override: {
        Args: { p_delivery_id: string; p_miles?: number; p_stage: string }
        Returns: undefined
      }
      record_counter_payment: {
        Args: { p_order_id: string; p_tendered?: number }
        Returns: string
      }
      record_counter_transfer: { Args: { p_order_id: string }; Returns: string }
      record_installment_payment: {
        Args: { p_installment_id: string; p_method: string }
        Returns: string
      }
      record_link_click: {
        Args: {
          p_code: string
          p_countable: boolean
          p_ip: string
          p_ua: string
        }
        Returns: Json
      }
      redeem_gift_card: {
        Args: { p_code: string; p_max_amount: number; p_order_id: string }
        Returns: number
      }
      redeem_meal_credit: {
        Args: { p_amount: number; p_customer_id: string; p_order_id: string }
        Returns: undefined
      }
      redeem_promo_for_order: {
        Args: {
          p_amount_off?: number
          p_customer_id?: string
          p_order_id: string
          p_promo_id: string
        }
        Returns: number
      }
      refund_meal_credit: {
        Args: { p_amount: number; p_customer_id: string; p_payment_id: string }
        Returns: undefined
      }
      refund_order: {
        Args: { p_amount: number; p_order_id: string; p_reason?: string }
        Returns: Json
      }
      register_push_subscription: {
        Args: {
          p_auth: string
          p_endpoint: string
          p_p256dh: string
          p_recipient_id: string
          p_recipient_type: string
          p_user_agent?: string
        }
        Returns: string
      }
      reject_dispatch: {
        Args: { p_delivery_id: string; p_reason?: string }
        Returns: undefined
      }
      reject_driver_withdrawal: {
        Args: { p_reason?: string; p_withdrawal_id: string }
        Returns: Json
      }
      release_order_credits: {
        Args: { p_order_id: string; p_promo_id?: string }
        Returns: undefined
      }
      release_order_now: { Args: { p_order_id: string }; Returns: undefined }
      reorder_combo_sets: {
        Args: { p_branch_id: string; p_combo_ids: string[] }
        Returns: undefined
      }
      reorder_item_modifier_groups: {
        Args: { p_group_ids: string[]; p_menu_item_id: string }
        Returns: undefined
      }
      reorder_kitchen_stations: {
        Args: { p_branch_id: string; p_ids: string[] }
        Returns: undefined
      }
      reorder_menu_categories: {
        Args: { p_branch_id: string; p_orders: Json }
        Returns: undefined
      }
      reorder_menu_items: {
        Args: { p_branch_id: string; p_orders: Json }
        Returns: undefined
      }
      reorder_modifier_options: {
        Args: { p_group_id: string; p_option_ids: string[] }
        Returns: undefined
      }
      request_driver_withdrawal: {
        Args: {
          p_account_name: string
          p_account_number: string
          p_bank_name: string
          p_branch_id: string
        }
        Returns: Json
      }
      request_package_change: {
        Args: {
          p_branch_seats?: number
          p_delivery_branch_ids?: string[]
          p_discount_code?: string
          p_expected_monthly?: number
          p_expected_one_time?: number
          p_note?: string
          p_plan_code: string
          p_restaurant_id: string
        }
        Returns: Json
      }
      requeue_failed_delivery: {
        Args: { p_delivery_id: string }
        Returns: undefined
      }
      reserve_order_credits: {
        Args: {
          p_customer_id?: string
          p_gift_card_amount?: number
          p_gift_card_code?: string
          p_order_id: string
          p_points?: number
          p_points_description?: string
          p_promo_amount?: number
          p_promo_id?: string
        }
        Returns: Json
      }
      reset_driver_reject_streak: {
        Args: { p_driver_id: string }
        Returns: undefined
      }
      reset_item_modifier_group: {
        Args: { p_group_id: string; p_menu_item_id: string }
        Returns: Json
      }
      resolve_custom_domain: {
        Args: { p_domain: string }
        Returns: {
          branch_slug: string
          match_level: string
          restaurant_slug: string
        }[]
      }
      resolve_storefront_path: {
        Args: { p_first: string; p_second?: string }
        Returns: {
          branch_slug: string
          public_base: string
          public_slug: string
          restaurant_slug: string
          segments: number
          status: string
        }[]
      }
      resolve_table_qr: {
        Args: { p_token: string }
        Returns: {
          accepting_orders: boolean
          branch_id: string
          branch_name: string
          branch_slug: string
          display_name: string
          requires_join_code: boolean
          restaurant_slug: string
          session_id: string
          session_mode: string
          session_status: string
          table_id: string
          table_number: string
        }[]
      }
      rotate_table_qr_token: { Args: { p_table_id: string }; Returns: string }
      save_catering_draft: {
        Args: {
          p_lines: Json
          p_message: string
          p_patch: Json
          p_quote_id: string
          p_staff_user: string
          p_totals: Json
        }
        Returns: number
      }
      save_combo: {
        Args: {
          p_branch_id: string
          p_combo_id: string
          p_description: string
          p_image_url: string
          p_is_active: boolean
          p_items: Json
          p_name: string
          p_total_price: number
        }
        Returns: string
      }
      save_group_lines: {
        Args: {
          p_append?: boolean
          p_by_organizer?: boolean
          p_lines: Json
          p_participant_id: string
          p_round_id: string
        }
        Returns: Json
      }
      save_meal_plan: {
        Args: { p_branch_id: string; p_plan: Json }
        Returns: string
      }
      send_catering_quote: { Args: { p_quote_id: string }; Returns: Json }
      set_branch_delivery: {
        Args: { p_branch_id: string; p_enabled: boolean }
        Returns: boolean
      }
      set_branch_delivery_hours: {
        Args: { p_branch_id: string; p_windows: Json }
        Returns: undefined
      }
      set_branch_hours: {
        Args: { p_branch_id: string; p_windows: Json }
        Returns: undefined
      }
      set_branch_location: {
        Args: {
          p_address: string
          p_branch_id: string
          p_lat?: number
          p_lng?: number
        }
        Returns: Json
      }
      set_branch_pickup_hours: {
        Args: { p_branch_id: string; p_windows: Json }
        Returns: undefined
      }
      set_branch_public_slug: {
        Args: { p_branch_id: string; p_slug: string }
        Returns: Json
      }
      set_branch_schedule_hours: {
        Args: { p_branch_id: string; p_windows: Json }
        Returns: undefined
      }
      set_catering_quote_notes: {
        Args: { p_equipment: Json; p_quote_id: string; p_staff_notes: string }
        Returns: undefined
      }
      set_combo_archived: {
        Args: { p_archived: boolean; p_combo_id: string }
        Returns: undefined
      }
      set_driver_kyc_status: {
        Args: {
          p_driver_id: string
          p_notes?: string
          p_status: Database["public"]["Enums"]["driver_kyc_status"]
        }
        Returns: undefined
      }
      set_driver_location: {
        Args: {
          p_battery?: number
          p_driver_id: string
          p_lat: number
          p_lng: number
        }
        Returns: undefined
      }
      set_driver_payout_qr: { Args: { p_path: string }; Returns: string }
      set_insight_action_status: {
        Args: { p_action_id: string; p_status: string }
        Returns: Json
      }
      set_item_86: {
        Args: { p_menu_item_id: string; p_sold_out: boolean; p_until?: string }
        Returns: Json
      }
      set_loyalty_settings: {
        Args: {
          p_birthday_points?: number
          p_branch_id: string
          p_expected_version: string
          p_gold: number
          p_labels?: Json
          p_perks?: Json
          p_platinum: number
          p_points_per_currency: number
          p_silver: number
        }
        Returns: Json
      }
      set_meal_plan_active: {
        Args: { p_active: boolean; p_plan_id: string }
        Returns: undefined
      }
      set_menu_item_category: {
        Args: {
          p_branch_id: string
          p_category_id: string
          p_display_order: number
          p_item_id: string
        }
        Returns: undefined
      }
      set_my_distance_unit: { Args: { p_unit: string }; Returns: number }
      set_my_favorite: {
        Args: { p_favorite: boolean; p_menu_item_id: string }
        Returns: boolean
      }
      set_my_language: {
        Args: { p_language: string; p_scope: string }
        Returns: number
      }
      set_order_item_prep_status: {
        Args: { p_order_item_id: string; p_prep_status: string }
        Returns: string
      }
      set_order_prep_minutes: {
        Args: { p_minutes: number; p_order_id: string }
        Returns: undefined
      }
      set_restaurant_name: {
        Args: { p_name: string; p_restaurant_id: string }
        Returns: Json
      }
      set_restaurant_suspended: {
        Args: { p_restaurant_id: string; p_suspended: boolean }
        Returns: undefined
      }
      set_staff_branch_scope: {
        Args: { p_branch_id: string; p_staff_id: string }
        Returns: Json
      }
      set_staff_role: {
        Args: {
          p_role: Database["public"]["Enums"]["staff_role"]
          p_staff_id: string
        }
        Returns: Json
      }
      set_staff_status: {
        Args: { p_staff_id: string; p_status: string }
        Returns: Json
      }
      set_stock: {
        Args: {
          p_counted_qty: number
          p_menu_item_id: string
          p_notes?: string
        }
        Returns: Json
      }
      set_subscription_plan_active: {
        Args: { p_active: boolean; p_code: string }
        Returns: undefined
      }
      set_table_session_status: {
        Args: { p_session_id: string; p_status: string }
        Returns: undefined
      }
      settle_table_session: {
        Args: { p_session_id: string; p_tendered?: number }
        Returns: Json
      }
      signage_claim_code: {
        Args: { p_branch_id: string; p_code: string; p_name: string }
        Returns: string
      }
      signage_feed: {
        Args: { p_etag?: string; p_secret: string }
        Returns: Json
      }
      signage_pair_start: { Args: { p_secret: string }; Returns: Json }
      staff_assign_driver: {
        Args: { p_delivery_id: string; p_driver_id: string }
        Returns: undefined
      }
      staff_can_ring_up: {
        Args: { p_branch_id: string; p_user_id: string }
        Returns: boolean
      }
      staff_dispatch_delivery: {
        Args: { p_delivery_id: string; p_restart?: boolean }
        Returns: Json
      }
      staff_meal_day_action: {
        Args: { p_action: string; p_args?: Json; p_day_id: string }
        Returns: Json
      }
      staff_meal_subscription_action: {
        Args: { p_action: string; p_args?: Json; p_subscription_id: string }
        Returns: Json
      }
      stamp_batch_offer: {
        Args: {
          p_batch_id: string
          p_driver_id: string
          p_expires_at: string
          p_history_entry: Json
          p_offered_at: string
          p_rows: Json
        }
        Returns: number
      }
      storefront_status: { Args: { p_branch_id: string }; Returns: Json }
      storefront_version: {
        Args: { p_branch_slug: string; p_restaurant_slug: string }
        Returns: number
      }
      stripe_connect_apply_charge_refunded: {
        Args: { p_account: string; p_charge: Json }
        Returns: Json
      }
      stripe_connect_apply_payment_intent: {
        Args: { p_account: string; p_intent: Json }
        Returns: Json
      }
      stripe_connect_record_dispute: {
        Args: { p_account: string; p_dispute: Json; p_event_type: string }
        Returns: Json
      }
      stripe_connect_record_refund: {
        Args: {
          p_account: string
          p_created_by?: string
          p_reason?: string
          p_refund: Json
        }
        Returns: Json
      }
      stripe_event_claim: {
        Args: { p_event_id: string; p_lease_seconds?: number; p_type: string }
        Returns: string
      }
      stripe_event_done: { Args: { p_event_id: string }; Returns: undefined }
      stripe_event_forget: { Args: { p_event_id: string }; Returns: boolean }
      stripe_event_seen: {
        Args: { p_event_id: string; p_type?: string }
        Returns: boolean
      }
      stripe_resolve_restaurant: {
        Args: { p_customer_id?: string; p_subscription_id?: string }
        Returns: string
      }
      stripe_sync_subscription: {
        Args: {
          p_cancel_at_period_end?: boolean
          p_items: Json
          p_period_end?: string
          p_period_start?: string
          p_restaurant_id: string
          p_status: string
          p_stripe_customer_id: string
          p_stripe_subscription_id: string
          p_trial_end?: string
        }
        Returns: Json
      }
      submit_payment_proof: {
        Args: { p_order_id: string; p_path: string }
        Returns: string
      }
      sweep_abandoned_carts: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      tier_for_lifetime_points: { Args: { p_points: number }; Returns: string }
      tier_for_points: {
        Args: { p_branch_id: string; p_points: number }
        Returns: string
      }
      tip_pool_distribution: {
        Args: { p_branch_id: string; p_from: string; p_to: string }
        Returns: {
          hours: number
          payout: number
          share: number
          staff_email: string
          staff_member_id: string
        }[]
      }
      toggle_item_availability: {
        Args: { p_active: boolean; p_item_id: string }
        Returns: undefined
      }
      undo_menu_import: { Args: { p_job_id: string }; Returns: Json }
      update_platform_settings: { Args: { p_patch: Json }; Returns: Json }
      upsert_billing_product: {
        Args: {
          p_code: string
          p_description?: string
          p_features?: Json
          p_included_seats?: number
          p_is_active?: boolean
          p_is_quantity?: boolean
          p_kind?: string
          p_monthly_price?: number
          p_name?: string
          p_one_time_price?: number
          p_seats_per_unit?: number
          p_sort_order?: number
          p_stripe_price_id?: string
          p_trial_days?: number
        }
        Returns: Json
      }
      upsert_customer_address: {
        Args: {
          p_address_id?: string
          p_city: string
          p_customer_id: string
          p_is_default?: boolean
          p_label: string
          p_lat: number
          p_line1: string
          p_line2: string
          p_lng: number
          p_notes?: string
          p_postal_code: string
          p_state: string
        }
        Returns: string
      }
      upsert_subscription_plan: {
        Args: {
          p_code: string
          p_is_active?: boolean
          p_limits: Json
          p_monthly_price: number
          p_name: string
        }
        Returns: undefined
      }
      validate_billing_discount: {
        Args: {
          p_branch_seats: number
          p_code: string
          p_delivery_branch_ids: string[]
          p_plan_code: string
          p_restaurant_id: string
        }
        Returns: Json
      }
      validate_promo_code: {
        Args: {
          p_branch_id: string
          p_code: string
          p_customer_id?: string
          p_subtotal: number
        }
        Returns: Json
      }
    }
    Enums: {
      delivery_status:
        | "pending"
        | "dispatching"
        | "assigned"
        | "picked_up"
        | "in_transit"
        | "delivered"
        | "failed"
        | "cancelled"
      driver_approval_status: "pending" | "approved" | "rejected" | "suspended"
      driver_kyc_status: "pending" | "verified" | "rejected" | "suspended"
      loyalty_tier: "bronze" | "silver" | "gold" | "platinum"
      order_channel: "dine_in" | "pickup" | "delivery" | "qr_ordering"
      order_status:
        | "pending"
        | "confirmed"
        | "preparing"
        | "ready"
        | "out_for_delivery"
        | "completed"
        | "cancelled"
        | "refunded"
      payment_status: "pending" | "completed" | "failed" | "refunded" | "voided"
      staff_role:
        | "owner"
        | "manager"
        | "cashier"
        | "kitchen"
        | "staff"
        | "admin"
        | "server"
        | "driver"
      staff_status: "pending" | "active" | "suspended" | "removed"
      subscription_status:
        | "trialing"
        | "active"
        | "past_due"
        | "cancelled"
        | "expired"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      delivery_status: [
        "pending",
        "dispatching",
        "assigned",
        "picked_up",
        "in_transit",
        "delivered",
        "failed",
        "cancelled",
      ],
      driver_approval_status: ["pending", "approved", "rejected", "suspended"],
      driver_kyc_status: ["pending", "verified", "rejected", "suspended"],
      loyalty_tier: ["bronze", "silver", "gold", "platinum"],
      order_channel: ["dine_in", "pickup", "delivery", "qr_ordering"],
      order_status: [
        "pending",
        "confirmed",
        "preparing",
        "ready",
        "out_for_delivery",
        "completed",
        "cancelled",
        "refunded",
      ],
      payment_status: ["pending", "completed", "failed", "refunded", "voided"],
      staff_role: [
        "owner",
        "manager",
        "cashier",
        "kitchen",
        "staff",
        "admin",
        "server",
        "driver",
      ],
      staff_status: ["pending", "active", "suspended", "removed"],
      subscription_status: [
        "trialing",
        "active",
        "past_due",
        "cancelled",
        "expired",
      ],
    },
  },
} as const
