
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

async function hashClientIp(ip: string, secret: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(ip),
  );

  return Array.from(
    new Uint8Array(signature),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

function validUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

function validTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}


// Only return expected validation/constraint messages; never leak raw SQL errors.
function dbOperationError(error: { message?: string }, fallback: string) {
  const message = error.message ?? "";
  const knownErrors = [
    "Employee is already clocked in",
    "Employee is not currently clocked in",
    "This manual shift overlaps an existing shift",
    "This edited shift overlaps an existing shift",
    "These edited hours overlap an existing shift",
    "This missed shift overlaps an existing shift",
    "This correction overlaps another existing shift",
    "A pending request already overlaps this time",
    "A correction request is already pending for this shift",
    "Clock-out must be after clock-in",
    "Clock-out time must be after clock-in time",
    "Pending request not found",
    "Edit reason is required",
    "Manager reason must contain at least 3 characters",
    "Time entry not found",
    "Shift is still clocked in",
    "Shift has correction history; review before deleting",
    "Shift is linked to an offline punch; review before deleting",
  ];
  return knownErrors.find((item) => message.includes(item)) ?? fallback;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders,
    });
  }

  if (request.method !== "POST") {
    return respond({ error: "Method not allowed" }, 405);
  }

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const secret = Deno.env.get("LOGIN_RATE_LIMIT_SECRET");

  if (!url || !serviceKey || !secret) {
    return respond({ error: "Service unavailable" }, 503);
  }

  try {
    const body = await request.json();

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return respond({ error: "Invalid request" }, 400);
    }

    const { action, actorId, pin, params } = body;




const allowedActions = [
  "get_employee_entries",
  "get_employee_all_entries",
  "verify_manager_login",
  "list_clockable_employees",
  "get_employee_correction_requests",
  "get_pending_correction_requests",
  "clock_in_employee",
  "clock_out_employee",
  "get_manager_hour_totals",
  "get_manager_shift_details",
  "submit_shift_correction",
  "submit_missed_shift_request",
  "review_shift_correction",
  "manager_approve_edited_request",
  "manager_create_manual_shift",
  "manager_update_time_entry",
  "manager_delete_shift",
  
];



    if (!allowedActions.includes(action)) {
      return respond({ error: "Operation not allowed" }, 403);
    }

    if (!validUuid(actorId) || typeof pin !== "string" ||
        !/^[0-9]{4}$/.test(pin)) {
      return respond({ error: "Invalid credentials" }, 400);
    }

    // The trusted gateway supplies this header.
    const clientIp = request.headers.get("cf-connecting-ip");

    if (!clientIp) {
      return respond({ error: "Service unavailable" }, 503);
    }

    const clientHash = await hashClientIp(clientIp, secret);

    const supabase = createClient(url, serviceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });

    // Authenticate before running any requested operation.
    const { data: actor, error: authError } = await supabase.rpc(
      "rate_limited_verify_clock_actor",
      {
        p_actor_id: actorId,
        p_pin: pin,
        p_client_hash: clientHash,
      },
    );

    if (authError) {
      console.error("Actor verification failed", authError.code);
      return respond({ error: "Service unavailable" }, 503);
    }

    if (actor?.status === "rate_limited") {
      return respond({ error: "Too many attempts" }, 429);
    }

    if (actor?.status !== "ok") {
      return respond({ error: "Invalid credentials" }, 401);
    }

    // Keep the manager login screen intact, but verify the manager PIN
    // through the same rate-limited server path as other operations.
    if (action === "verify_manager_login") {
      if (actor.role !== "manager") {
        return respond({ error: "Not authorized" }, 403);
      }
      return respond({ data: true });
    }

    // A logged-in manager needs the roster for the Add Shift form.
    if (action === "list_clockable_employees") {
      if (actor.role !== "manager") {
        return respond({ error: "Not authorized" }, 403);
      }
      const { data, error } = await supabase.rpc("list_clockable_employees");
      if (error) {
        console.error("Manager roster lookup failed", error.code);
        return respond({ error: "Unable to load employee list" }, 400);
      }
      return respond({ data });
    }

    // Employee can read only their own shift history.
    if (
      action === "get_employee_entries" ||
      action === "get_employee_all_entries"
    ) {
      if (actor.id !== actorId || actor.can_clock !== true) {
        return respond({ error: "Not authorized" }, 403);
      }

      const { data, error } = await supabase.rpc(
        action,
        {
          p_employee_id: actorId,
          p_pin: pin,
        },
      );

      if (error) {
        console.error("Employee entries failed", error.code);
        return respond({ error: "Operation failed" }, 400);
      }

      return respond({ data });
    }

// Employee clock-in and clock-out.
// The authenticated employee can only modify their own time entries.
if (
  action === "clock_in_employee" ||
  action === "clock_out_employee"
) {
  if (actor.id !== actorId || actor.can_clock !== true) {
    return respond({ error: "Not authorized" }, 403);
  }

  const { data, error } = await supabase.rpc(action, {
    p_employee_id: actorId,
    p_pin: pin,
  });

  if (error) {
    console.error("Clock operation failed", error.code);

    return respond(
      { error: dbOperationError(error, "Clock operation failed") },
      400,
    );
  }

  return respond({ data });
}

// Employees can view their own correction requests.
if (action === "get_employee_correction_requests") {
  if (actor.id !== actorId || actor.can_clock !== true) {
    return respond({ error: "Not authorized" }, 403);
  }

  const { data, error } = await supabase.rpc(
    "get_employee_correction_requests",
    {
      p_employee_id: actorId,
      p_pin: pin,
    },
  );

  if (error) {
    console.error("Employee corrections failed", error.code);
    return respond({ error: "Operation failed" }, 400);
  }

  return respond({ data });
}

// Only managers can view pending correction requests.
if (action === "get_pending_correction_requests") {
  if (actor.id !== actorId || actor.role !== "manager") {
    return respond({ error: "Not authorized" }, 403);
  }

  const { data, error } = await supabase.rpc(
    "get_pending_correction_requests",
    {
      p_manager_id: actorId,
      p_pin: pin,
    },
  );

  if (error) {
    console.error("Manager corrections failed", error.code);
    return respond({ error: "Operation failed" }, 400);
  }

  return respond({ data });
}

// Employees can submit corrections and missing-shift requests.
if (
  action === "submit_shift_correction" ||
  action === "submit_missed_shift_request"
) {
  if (actor.id !== actorId || actor.can_clock !== true) {
    return respond({ error: "Not authorized" }, 403);
  }

  const clockIn = params?.clockIn;
  const clockOut = params?.clockOut;
  const reason = params?.reason;

  if (
    !validTimestamp(clockIn) ||
    !validTimestamp(clockOut) ||
    Date.parse(clockOut) <= Date.parse(clockIn)
  ) {
    return respond({ error: "Invalid shift times" }, 400);
  }

  if (
    typeof reason !== "string" ||
    reason.trim().length < 3 ||
    reason.trim().length > 500
  ) {
    return respond({ error: "Invalid reason" }, 400);
  }

  const rpcPayload: Record<string, unknown> = {
    p_employee_id: actor.id,
    p_pin: pin,
    p_requested_clock_in: clockIn,
    p_requested_clock_out: clockOut,
    p_reason: reason.trim(),
  };

  if (action === "submit_shift_correction") {
    if (!validUuid(params?.timeEntryId)) {
      return respond({ error: "Invalid shift ID" }, 400);
    }

    rpcPayload.p_time_entry_id = params.timeEntryId;
  }

  const { error } = await supabase.rpc(action, rpcPayload);

  if (error) {
    console.error("Correction submission failed", error.code);
    return respond(
      { error: dbOperationError(error, "Unable to submit correction request") },
      400,
    );
  }

  return respond({ data: null });
}

// Only managers can review and approve correction requests.
if (
  action === "review_shift_correction" ||
  action === "manager_approve_edited_request"
) {
  if (actor.id !== actorId || actor.role !== "manager") {
    return respond({ error: "Not authorized" }, 403);
  }

  if (!validUuid(params?.requestId)) {
    return respond({ error: "Invalid request ID" }, 400);
  }

  let rpcPayload: Record<string, unknown>;

  if (action === "review_shift_correction") {
    const decision = params?.decision;
    const note = params?.note;

    if (decision !== "approved" && decision !== "rejected") {
      return respond({ error: "Invalid decision" }, 400);
    }

    if (
      note !== undefined &&
      note !== null &&
      (typeof note !== "string" || note.length > 1000)
    ) {
      return respond({ error: "Invalid manager note" }, 400);
    }

    rpcPayload = {
      p_manager_id: actor.id,
      p_pin: pin,
      p_request_id: params.requestId,
      p_decision: decision,
      p_manager_note: typeof note === "string"
        ? note.trim()
        : null,
    };
  } else {
    const clockIn = params?.clockIn;
    const clockOut = params?.clockOut;
    const reason = params?.reason;

    if (
      !validTimestamp(clockIn) ||
      !validTimestamp(clockOut) ||
      Date.parse(clockOut) <= Date.parse(clockIn)
    ) {
      return respond({ error: "Invalid shift times" }, 400);
    }

    if (
      typeof reason !== "string" ||
      reason.trim().length < 3 ||
      reason.trim().length > 500
    ) {
      return respond({ error: "Invalid edit reason" }, 400);
    }

    rpcPayload = {
      p_manager_id: actor.id,
      p_manager_pin: pin,
      p_request_id: params.requestId,
      p_clock_in: clockIn,
      p_clock_out: clockOut,
      p_edit_reason: reason.trim(),
    };
  }

  const { error } = await supabase.rpc(action, rpcPayload);

  if (error) {
    console.error("Manager correction review failed", error.code);
    return respond(
      { error: dbOperationError(error, "Unable to review correction request") },
      400,
    );
  }

  return respond({ data: null });
}

// Managers can retrieve detailed shift records.
if (action === "get_manager_shift_details") {
  if (actor.id !== actorId || actor.role !== "manager") {
    return respond({ error: "Not authorized" }, 403);
  }

  const startDate = params?.startDate;
  const endDate = params?.endDate;

  if (
    !validTimestamp(startDate) ||
    !validTimestamp(endDate) ||
    Date.parse(endDate) <= Date.parse(startDate)
  ) {
    return respond({ error: "Invalid date range" }, 400);
  }

  const { data, error } = await supabase.rpc(
    "get_manager_shift_details",
    {
      p_manager_id: actor.id,
      p_pin: pin,
      p_start_date: startDate,
      p_end_date: endDate,
    },
  );

  if (error) {
    console.error("Manager shift details failed", error.code);
    return respond({ error: "Unable to retrieve shifts" }, 400);
  }

  return respond({ data });
}

// Managers can create missing shifts or edit existing shifts.
if (
  action === "manager_create_manual_shift" ||
  action === "manager_update_time_entry"
) {
  if (actor.id !== actorId || actor.role !== "manager") {
    return respond({ error: "Not authorized" }, 403);
  }

  const clockIn = params?.clockIn;
  const clockOut = params?.clockOut;
  const reason = params?.reason;

  if (
    !validTimestamp(clockIn) ||
    !validTimestamp(clockOut) ||
    Date.parse(clockOut) <= Date.parse(clockIn)
  ) {
    return respond({ error: "Invalid shift times" }, 400);
  }

  if (
    typeof reason !== "string" ||
    reason.trim().length < 3 ||
    reason.trim().length > 500
  ) {
    return respond({ error: "Invalid edit reason" }, 400);
  }

  const rpcPayload: Record<string, unknown> = {
    p_manager_id: actor.id,
    p_manager_pin: pin,
    p_clock_in: clockIn,
    p_clock_out: clockOut,
    p_edit_reason: reason.trim(),
  };

  if (action === "manager_create_manual_shift") {
    if (!validUuid(params?.employeeId)) {
      return respond({ error: "Invalid employee ID" }, 400);
    }

    rpcPayload.p_employee_id = params.employeeId;
  } else {
    if (!validUuid(params?.timeEntryId)) {
      return respond({ error: "Invalid shift ID" }, 400);
    }

    rpcPayload.p_time_entry_id = params.timeEntryId;
  }

  const { data, error } = await supabase.rpc(
    action,
    rpcPayload,
  );

  if (error) {
    console.error("Manager shift operation failed", error.code);

    return respond(
      { error: dbOperationError(error, "Unable to save shift. Check times and overlaps.") },
      400,
    );
  }

  return respond({ data });
}

// A manager may delete an ended shift; the database stores an audit copy.
if (action === "manager_delete_shift") {
  if (actor.id !== actorId || actor.role !== "manager") {
    return respond({ error: "Not authorized" }, 403);
  }
  const timeEntryId = params?.timeEntryId;
  const reason = params?.reason;
  if (!validUuid(timeEntryId)) {
    return respond({ error: "Invalid shift ID" }, 400);
  }
  if (typeof reason !== "string" || reason.trim().length < 3 || reason.trim().length > 500) {
    return respond({ error: "Deletion reason must contain 3 to 500 characters" }, 400);
  }
  const { data, error } = await supabase.rpc("manager_delete_shift", {
    p_manager_id: actor.id,
    p_manager_pin: pin,
    p_time_entry_id: timeEntryId,
    p_reason: reason.trim(),
  });
  if (error) {
    console.error("Manager delete shift failed", error.code);
    return respond({ error: dbOperationError(error, "Unable to delete shift") }, 400);
  }
  return respond({ data });
}

    // Manager reports require a verified manager account.
    if (action === "get_manager_hour_totals") {
      if (actor.role !== "manager") {
        return respond({ error: "Not authorized" }, 403);
      }

      const startDate = params?.startDate;
      const endDate = params?.endDate;

      if (
        typeof startDate !== "string" ||
        typeof endDate !== "string" ||
        !Number.isFinite(Date.parse(startDate)) ||
        !Number.isFinite(Date.parse(endDate)) ||
        Date.parse(endDate) <= Date.parse(startDate)
      ) {
        return respond({ error: "Invalid date range" }, 400);
      }

      const { data, error } = await supabase.rpc(
        "get_manager_hour_totals",
        {
          p_manager_id: actor.id,
          p_pin: pin,
          p_start_date: startDate,
          p_end_date: endDate,
        },
      );

      if (error) {
        console.error("Manager totals failed", error.code);
        return respond({ error: "Operation failed" }, 400);
      }

      return respond({ data });
    }

    return respond({ error: "Operation not allowed" }, 403);
  } catch (error) {
    console.error("Clock API request error", error instanceof Error ? error.name : "unknown");
    return respond({ error: "Invalid request" }, 400);
  }
});
