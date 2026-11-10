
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

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const rateLimitSecret = Deno.env.get("LOGIN_RATE_LIMIT_SECRET");

    if (!supabaseUrl || !serviceKey || !rateLimitSecret) {
        return respond({ error: "Login service unavailable" }, 503);
    }

    try {
        const body = await request.json();
        const pin = body?.pin;

        if (typeof pin !== "string" || !/^[0-9]{4}$/.test(pin)) {
            return respond({ error: "Invalid PIN format" }, 400);
        }

        // Use the IP provided by the trusted Supabase edge gateway.
        // Do not accept an IP or client identifier from the request body.
     const clientIp = request.headers.get("cf-connecting-ip");

if (!clientIp) {
  return respond({ error: "Login service unavailable" }, 503);
}

        const clientHash = await hashClientIp(
            clientIp,
            rateLimitSecret,
        );

        const supabase = createClient(supabaseUrl, serviceKey, {
            auth: {
                autoRefreshToken: false,
                persistSession: false,
            },
        });

        const { data, error } = await supabase.rpc(
            "rate_limited_employee_pin_login",
            {
                p_pin: pin,
                p_client_hash: clientHash,
            },
        );

        if (error) {
            if (error.message.includes("Too many login attempts")) {
                return respond(
                    { error: "Too many attempts. Try again later." },
                    429,
                );
            }

            console.error("Employee login database error", error.code);
            return respond({ error: "Login service unavailable" }, 503);
        }

        if (!Array.isArray(data) || data.length !== 1) {
            return respond({ error: "Incorrect PIN" }, 401);
        }

        const employee = data[0];

        return respond({
            employee: {
                id: employee.id,
                name: employee.name,
                role: employee.role,
                can_clock: employee.can_clock,
            },
        });
    } catch {
        return respond({ error: "Unable to process login" }, 400);
    }
});
