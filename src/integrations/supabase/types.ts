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
    PostgrestVersion: "14.1"
  }
  public: {
    Tables: {
      audit_logs: {
        Row: {
          action_performed: string
          created_at: string
          id: string
          new_value: Json | null
          old_value: Json | null
          record_id: string | null
          role: string
          table_name: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          action_performed: string
          created_at?: string
          id?: string
          new_value?: Json | null
          old_value?: Json | null
          record_id?: string | null
          role: string
          table_name?: string | null
          user_id: string
        }
        Update: {
          action_performed?: string
          created_at?: string
          id?: string
          new_value?: Json | null
          old_value?: Json | null
          record_id?: string | null
          role?: string
          table_name?: string | null
          user_id?: string
        }
        Relationships: []
      }
      bank_products: {
        Row: {
          active: boolean | null
          bank_name: string | null
          created_at: string | null
          id: string
          interest_rate: number | null
          interest_rate_period: string | null
          interest_calculation_method: string | null
          min_term_months: number | null
          rate_status: string | null
          max_amount: number | null
          max_term_months: number | null
          min_amount: number | null
          processing_days: number | null
        }
        ComputedFields: never
        Insert: {
          active?: boolean | null
          bank_name?: string | null
          created_at?: string | null
          id?: string
          interest_rate?: number | null
          interest_rate_period?: string | null
          interest_calculation_method?: string | null
          min_term_months?: number | null
          rate_status?: string | null
          max_amount?: number | null
          max_term_months?: number | null
          min_amount?: number | null
          processing_days?: number | null
        }
        Update: {
          active?: boolean | null
          bank_name?: string | null
          created_at?: string | null
          id?: string
          interest_rate?: number | null
          interest_rate_period?: string | null
          interest_calculation_method?: string | null
          min_term_months?: number | null
          rate_status?: string | null
          max_amount?: number | null
          max_term_months?: number | null
          min_amount?: number | null
          processing_days?: number | null
        }
        Relationships: []
      }
      consent_history: {
        Row: {
          changed_by: string | null
          consent_type: string
          created_at: string
          id: string
          new_value: boolean
          previous_value: boolean | null
          source: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          changed_by?: string | null
          consent_type: string
          created_at?: string
          id?: string
          new_value: boolean
          previous_value?: boolean | null
          source?: string
          user_id: string
        }
        Update: {
          changed_by?: string | null
          consent_type?: string
          created_at?: string
          id?: string
          new_value?: boolean
          previous_value?: boolean | null
          source?: string
          user_id?: string
        }
        Relationships: []
      }
      credit_checks: {
        Row: {
          adverse_count: number | null
          checked_by: string
          created_at: string
          full_name: string
          id: string
          nrc_number: string
          open_accounts: number | null
          probability_of_default: number | null
          recommendation: string | null
          risk_level: string | null
          score: number | null
          score_rating: string | null
          status: string
          summary: string | null
          total_outstanding_zmw: number | null
        }
        ComputedFields: never
        Insert: {
          adverse_count?: number | null
          checked_by: string
          created_at?: string
          full_name: string
          id?: string
          nrc_number: string
          open_accounts?: number | null
          probability_of_default?: number | null
          recommendation?: string | null
          risk_level?: string | null
          score?: number | null
          score_rating?: string | null
          status?: string
          summary?: string | null
          total_outstanding_zmw?: number | null
        }
        Update: {
          adverse_count?: number | null
          checked_by?: string
          created_at?: string
          full_name?: string
          id?: string
          nrc_number?: string
          open_accounts?: number | null
          probability_of_default?: number | null
          recommendation?: string | null
          risk_level?: string | null
          score?: number | null
          score_rating?: string | null
          status?: string
          summary?: string | null
          total_outstanding_zmw?: number | null
        }
        Relationships: []
      }
      edge_request_log: {
        Row: {
          created_at: string
          function_name: string
          id: string
          nonce: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          function_name: string
          id?: string
          nonce: string
          user_id: string
        }
        Update: {
          created_at?: string
          function_name?: string
          id?: string
          nonce?: string
          user_id?: string
        }
        Relationships: []
      }
      incident_ingestion_events: {
        Row: {
          created_at: string
          event_type: string
          external_event_id: string
          id: string
          incident_id: string | null
          source: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          event_type: string
          external_event_id: string
          id?: string
          incident_id?: string | null
          source: string
        }
        Update: {
          created_at?: string
          event_type?: string
          external_event_id?: string
          id?: string
          incident_id?: string | null
          source?: string
        }
        Relationships: [
          {
            foreignKeyName: "incident_ingestion_events_incident_id_fkey"
            columns: ["incident_id"]
            isOneToOne: false
            referencedRelation: "incidents"
            referencedColumns: ["id"]
          },
        ]
      }
      incident_source_syncs: {
        Row: {
          last_attempt_at: string | null
          last_error_code: string | null
          last_imported: number
          last_success_at: string | null
          source: string
        }
        ComputedFields: never
        Insert: {
          last_attempt_at?: string | null
          last_error_code?: string | null
          last_imported?: number
          last_success_at?: string | null
          source: string
        }
        Update: {
          last_attempt_at?: string | null
          last_error_code?: string | null
          last_imported?: number
          last_success_at?: string | null
          source?: string
        }
        Relationships: []
      }
      incidents: {
        Row: {
          acknowledged_at: string | null
          acknowledged_by: string | null
          audit_log_id: string | null
          correlation_id: string | null
          created_at: string
          external_url: string | null
          id: string
          investigating_at: string | null
          investigating_by: string | null
          occurred_at: string
          operation: string
          resolution_code: string | null
          resolved_at: string | null
          resolved_by: string | null
          severity: string
          source: string
          status: string
          summary: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          acknowledged_at?: string | null
          acknowledged_by?: string | null
          audit_log_id?: string | null
          correlation_id?: string | null
          created_at?: string
          external_url?: string | null
          id?: string
          investigating_at?: string | null
          investigating_by?: string | null
          occurred_at?: string
          operation: string
          resolution_code?: string | null
          resolved_at?: string | null
          resolved_by?: string | null
          severity: string
          source?: string
          status?: string
          summary: string
          updated_at?: string
        }
        Update: {
          acknowledged_at?: string | null
          acknowledged_by?: string | null
          audit_log_id?: string | null
          correlation_id?: string | null
          created_at?: string
          external_url?: string | null
          id?: string
          investigating_at?: string | null
          investigating_by?: string | null
          occurred_at?: string
          operation?: string
          resolution_code?: string | null
          resolved_at?: string | null
          resolved_by?: string | null
          severity?: string
          source?: string
          status?: string
          summary?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "incidents_audit_log_id_fkey"
            columns: ["audit_log_id"]
            isOneToOne: false
            referencedRelation: "audit_logs"
            referencedColumns: ["id"]
          },
        ]
      }
      kyc: {
        Row: {
          created_at: string | null
          employee_number: string | null
          employer: string | null
          id: string
          nrc_number: string | null
          phone_number: string | null
          status: string | null
          updated_at: string | null
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string | null
          employee_number?: string | null
          employer?: string | null
          id?: string
          nrc_number?: string | null
          phone_number?: string | null
          status?: string | null
          updated_at?: string | null
          user_id?: string | null
        }
        Update: {
          created_at?: string | null
          employee_number?: string | null
          employer?: string | null
          id?: string
          nrc_number?: string | null
          phone_number?: string | null
          status?: string | null
          updated_at?: string | null
          user_id?: string | null
        }
        Relationships: []
      }
      loan_applications: {
        Row: {
          admin_notes: string | null
          consent_accepted: boolean | null
          crb_checked_at: string | null
          crb_status: string | null
          created_at: string
          credit_score: number | null
          decision: string | null
          decision_reason: string | null
          deductions: number | null
          employee_number: string | null
          employer: string | null
          estimated_monthly_repayment: number | null
          fraud_flag: boolean | null
          fraud_score: number | null
          full_name: string | null
          gov_id_number: string | null
          gov_id_type: string | null
          gross_salary: number | null
          id: string
          interest_rate: number | null
          net_salary: number | null
          nrc_number: string | null
          requested_amount: number | null
          risk_level: string | null
          selected_interest_rate: number | null
          selected_lender: string | null
          selected_repayment_months: number | null
          signature_name: string | null
          status: string
          underwriting_score: number | null
          updated_at: string
          user_id: string
          verification_notes: string | null
          verification_passed: boolean | null
        }
        ComputedFields: never
        Insert: {
          admin_notes?: string | null
          consent_accepted?: boolean | null
          crb_checked_at?: string | null
          crb_status?: string | null
          created_at?: string
          credit_score?: number | null
          decision?: string | null
          decision_reason?: string | null
          deductions?: number | null
          employee_number?: string | null
          employer?: string | null
          estimated_monthly_repayment?: number | null
          fraud_flag?: boolean | null
          fraud_score?: number | null
          full_name?: string | null
          gov_id_number?: string | null
          gov_id_type?: string | null
          gross_salary?: number | null
          id?: string
          interest_rate?: number | null
          net_salary?: number | null
          nrc_number?: string | null
          requested_amount?: number | null
          risk_level?: string | null
          selected_interest_rate?: number | null
          selected_lender?: string | null
          selected_repayment_months?: number | null
          signature_name?: string | null
          status?: string
          underwriting_score?: number | null
          updated_at?: string
          user_id: string
          verification_notes?: string | null
          verification_passed?: boolean | null
        }
        Update: {
          admin_notes?: string | null
          consent_accepted?: boolean | null
          crb_checked_at?: string | null
          crb_status?: string | null
          created_at?: string
          credit_score?: number | null
          decision?: string | null
          decision_reason?: string | null
          deductions?: number | null
          employee_number?: string | null
          employer?: string | null
          estimated_monthly_repayment?: number | null
          fraud_flag?: boolean | null
          fraud_score?: number | null
          full_name?: string | null
          gov_id_number?: string | null
          gov_id_type?: string | null
          gross_salary?: number | null
          id?: string
          interest_rate?: number | null
          net_salary?: number | null
          nrc_number?: string | null
          requested_amount?: number | null
          risk_level?: string | null
          selected_interest_rate?: number | null
          selected_lender?: string | null
          selected_repayment_months?: number | null
          signature_name?: string | null
          status?: string
          underwriting_score?: number | null
          updated_at?: string
          user_id?: string
          verification_notes?: string | null
          verification_passed?: boolean | null
        }
        Relationships: []
      }
      loan_results: {
        Row: {
          created_at: string
          id: string
          interest_rate: number | null
          max_limit_zmw: number | null
          user_id: string
          zmw_client_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          interest_rate?: number | null
          max_limit_zmw?: number | null
          user_id: string
          zmw_client_id: string
        }
        Update: {
          created_at?: string
          id?: string
          interest_rate?: number | null
          max_limit_zmw?: number | null
          user_id?: string
          zmw_client_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "loan_results_zmw_client_id_fkey"
            columns: ["zmw_client_id"]
            isOneToOne: false
            referencedRelation: "underwriting_queue"
            referencedColumns: ["zmw_client_id"]
          },
        ]
      }
      notifications: {
        Row: {
          application_id: string | null
          created_at: string | null
          id: string
          message: string | null
          title: string | null
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          application_id?: string | null
          created_at?: string | null
          id?: string
          message?: string | null
          title?: string | null
          user_id?: string | null
        }
        Update: {
          application_id?: string | null
          created_at?: string | null
          id?: string
          message?: string | null
          title?: string | null
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "notifications_application_id_fkey"
            columns: ["application_id"]
            isOneToOne: false
            referencedRelation: "loan_applications"
            referencedColumns: ["id"]
          },
        ]
      }
      payouts: {
        Row: {
          amount_zmw: number
          created_at: string
          id: string
          lender: string
          paid_date: string | null
          period: string
          processed_by: string | null
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount_zmw?: number
          created_at?: string
          id?: string
          lender: string
          paid_date?: string | null
          period: string
          processed_by?: string | null
          status?: string
          updated_at?: string
        }
        Update: {
          amount_zmw?: number
          created_at?: string
          id?: string
          lender?: string
          paid_date?: string | null
          period?: string
          processed_by?: string | null
          status?: string
          updated_at?: string
        }
        Relationships: []
      }
      payroll_deduction_authorizations: {
        Row: {
          agreement_text: string
          agreement_version: string
          authorized_amount: number | null
          authorized_term_months: number | null
          created_at: string
          id: string
          ip_address: string | null
          loan_application_id: string | null
          revoked_at: string | null
          signature_name: string
          signed_at: string
          signer_employee_number: string | null
          signer_employer: string | null
          signer_full_name: string | null
          signer_nrc: string | null
          status: string
          user_agent: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          agreement_text: string
          agreement_version: string
          authorized_amount?: number | null
          authorized_term_months?: number | null
          created_at?: string
          id?: string
          ip_address?: string | null
          loan_application_id?: string | null
          revoked_at?: string | null
          signature_name: string
          signed_at?: string
          signer_employee_number?: string | null
          signer_employer?: string | null
          signer_full_name?: string | null
          signer_nrc?: string | null
          status?: string
          user_agent?: string | null
          user_id: string
        }
        Update: {
          agreement_text?: string
          agreement_version?: string
          authorized_amount?: number | null
          authorized_term_months?: number | null
          created_at?: string
          id?: string
          ip_address?: string | null
          loan_application_id?: string | null
          revoked_at?: string | null
          signature_name?: string
          signed_at?: string
          signer_employee_number?: string | null
          signer_employer?: string | null
          signer_full_name?: string | null
          signer_nrc?: string | null
          status?: string
          user_agent?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "payroll_deduction_authorizations_loan_application_id_fkey"
            columns: ["loan_application_id"]
            isOneToOne: false
            referencedRelation: "loan_applications"
            referencedColumns: ["id"]
          },
        ]
      }
      payroll_integrations: {
        Row: {
          api_endpoint: string | null
          config: Json | null
          created_at: string
          created_by: string | null
          id: string
          provider_name: string
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          api_endpoint?: string | null
          config?: Json | null
          created_at?: string
          created_by?: string | null
          id?: string
          provider_name: string
          status?: string
          updated_at?: string
        }
        Update: {
          api_endpoint?: string | null
          config?: Json | null
          created_at?: string
          created_by?: string | null
          id?: string
          provider_name?: string
          status?: string
          updated_at?: string
        }
        Relationships: []
      }
      products: {
        Row: {
          created_at: string
          created_by: string | null
          description: string | null
          id: string
          name: string
          pricing: Json | null
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          description?: string | null
          id?: string
          name: string
          pricing?: Json | null
          status?: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          description?: string | null
          id?: string
          name?: string
          pricing?: Json | null
          status?: string
          updated_at?: string
        }
        Relationships: []
      }
      profiles: {
        Row: {
          account_status: string
          consent_accepted: boolean
          consent_analytics: boolean
          consent_crb_check: boolean
          consent_data_sharing_lenders: boolean
          consent_marketing: boolean
          consent_signed_at: string | null
          consents_updated_at: string | null
          created_at: string
          email: string | null
          employee_number: string | null
          employer: string | null
          existing_obligations: number | null
          full_name: string | null
          id: string
          kyc_status: Database["public"]["Enums"]["kyc_status"]
          ministry: string | null
          net_salary: number | null
          nrc_number: string | null
          nrc_verified: boolean
          phone: string | null
          phone_verified: boolean
          role: string | null
          salary: number | null
          updated_at: string
          user_id: string
          years_of_service: number | null
        }
        ComputedFields: never
        Insert: {
          account_status?: string
          consent_accepted?: boolean
          consent_analytics?: boolean
          consent_crb_check?: boolean
          consent_data_sharing_lenders?: boolean
          consent_marketing?: boolean
          consent_signed_at?: string | null
          consents_updated_at?: string | null
          created_at?: string
          email?: string | null
          employee_number?: string | null
          employer?: string | null
          existing_obligations?: number | null
          full_name?: string | null
          id?: string
          kyc_status?: Database["public"]["Enums"]["kyc_status"]
          ministry?: string | null
          net_salary?: number | null
          nrc_number?: string | null
          nrc_verified?: boolean
          phone?: string | null
          phone_verified?: boolean
          role?: string | null
          salary?: number | null
          updated_at?: string
          user_id: string
          years_of_service?: number | null
        }
        Update: {
          account_status?: string
          consent_accepted?: boolean
          consent_analytics?: boolean
          consent_crb_check?: boolean
          consent_data_sharing_lenders?: boolean
          consent_marketing?: boolean
          consent_signed_at?: string | null
          consents_updated_at?: string | null
          created_at?: string
          email?: string | null
          employee_number?: string | null
          employer?: string | null
          existing_obligations?: number | null
          full_name?: string | null
          id?: string
          kyc_status?: Database["public"]["Enums"]["kyc_status"]
          ministry?: string | null
          net_salary?: number | null
          nrc_number?: string | null
          nrc_verified?: boolean
          phone?: string | null
          phone_verified?: boolean
          role?: string | null
          salary?: number | null
          updated_at?: string
          user_id?: string
          years_of_service?: number | null
        }
        Relationships: []
      }
      report_sync_state: {
        Row: {
          created_at: string
          id: string
          last_error: string | null
          last_synced_at: string | null
          last_synced_by: string | null
          row_counts: NonNullable<Json>
          spreadsheet_id: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id: string
          last_error?: string | null
          last_synced_at?: string | null
          last_synced_by?: string | null
          row_counts?: NonNullable<Json>
          spreadsheet_id?: string | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          last_error?: string | null
          last_synced_at?: string | null
          last_synced_by?: string | null
          row_counts?: NonNullable<Json>
          spreadsheet_id?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      retention_runs: {
        Row: {
          consent_history_archived: number
          edge_logs_deleted: number
          id: string
          loan_apps_deleted: number
          notes: string | null
          notifications_deleted: number
          ran_at: string
        }
        ComputedFields: never
        Insert: {
          consent_history_archived?: number
          edge_logs_deleted?: number
          id?: string
          loan_apps_deleted?: number
          notes?: string | null
          notifications_deleted?: number
          ran_at?: string
        }
        Update: {
          consent_history_archived?: number
          edge_logs_deleted?: number
          id?: string
          loan_apps_deleted?: number
          notes?: string | null
          notifications_deleted?: number
          ran_at?: string
        }
        Relationships: []
      }
      risk_flags: {
        Row: {
          application_id: string
          created_at: string
          flag_type: string
          flags: Json | null
          fraud_score: number | null
          id: string
          resolution_notes: string | null
          resolved_at: string | null
          resolved_by: string | null
          status: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          application_id: string
          created_at?: string
          flag_type: string
          flags?: Json | null
          fraud_score?: number | null
          id?: string
          resolution_notes?: string | null
          resolved_at?: string | null
          resolved_by?: string | null
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          application_id?: string
          created_at?: string
          flag_type?: string
          flags?: Json | null
          fraud_score?: number | null
          id?: string
          resolution_notes?: string | null
          resolved_at?: string | null
          resolved_by?: string | null
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "risk_flags_application_id_fkey"
            columns: ["application_id"]
            isOneToOne: false
            referencedRelation: "loan_applications"
            referencedColumns: ["id"]
          },
        ]
      }
      underwriting_queue: {
        Row: {
          created_at: string
          debt_zmw: number
          id: string
          income_zmw: number
          score_result: number | null
          status: string
          updated_at: string
          user_id: string
          zmw_client_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          debt_zmw: number
          id?: string
          income_zmw: number
          score_result?: number | null
          status?: string
          updated_at?: string
          user_id: string
          zmw_client_id: string
        }
        Update: {
          created_at?: string
          debt_zmw?: number
          id?: string
          income_zmw?: number
          score_result?: number | null
          status?: string
          updated_at?: string
          user_id?: string
          zmw_client_id?: string
        }
        Relationships: []
      }
      user_roles: {
        Row: {
          id: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        ComputedFields: never
        Insert: {
          id?: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        Update: {
          id?: string
          role?: Database["public"]["Enums"]["app_role"]
          user_id?: string
        }
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      calculate_zmw_underwriting: {
        Args: { p_debt: number; p_income: number }
        Returns: {
          calculated_score: number
          max_limit: number
        }[]
      }
      check_connection: { Args: Record<PropertyKey, never>; Returns: Json }
      has_role: {
        Args: {
          _role: Database["public"]["Enums"]["app_role"]
          _user_id: string
        }
        Returns: boolean
      }
      log_audit: {
        Args: {
          _action: string
          _new_value?: Json
          _old_value?: Json
          _record_id?: string
          _role: string
          _table_name?: string
          _user_id: string
        }
        Returns: undefined
      }
      record_external_incident: {
        Args: {
          p_correlation_id?: string
          p_event_type: string
          p_external_event_id: string
          p_external_url?: string
          p_occurred_at?: string
          p_operation: string
          p_severity: string
          p_source: string
          p_summary: string
        }
        Returns: string
      }
      run_data_retention_purge: {
        Args: Record<PropertyKey, never>
        Returns: {
          consent_history_archived: number
          edge_logs_deleted: number
          id: string
          loan_apps_deleted: number
          notes: string | null
          notifications_deleted: number
          ran_at: string
        }
        SetofOptions: {
          from: "*"
          to: "retention_runs"
          isOneToOne: true
          isSetofReturn: false
        }
      }
    }
    Enums: {
      app_role:
        | "admin"
        | "user"
        | "super_admin"
        | "super_user"
        | "compliance_team"
        | "data_entry_team"
      kyc_status:
        | "PENDING"
        | "IN_REVIEW"
        | "COMPLETED"
        | "REJECTED"
        | "VERIFIED"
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
      app_role: [
        "admin",
        "user",
        "super_admin",
        "super_user",
        "compliance_team",
        "data_entry_team",
      ],
      kyc_status: ["PENDING", "IN_REVIEW", "COMPLETED", "REJECTED", "VERIFIED"],
    },
  },
} as const
