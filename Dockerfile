FROM denoland/deno:alpine

WORKDIR /app

COPY supabase ./supabase

EXPOSE 8000

CMD ["run", "--allow-net", "--allow-env", "supabase/functions/api/index.ts"]
