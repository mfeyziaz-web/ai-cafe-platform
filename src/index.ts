const worker = {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        status: "ok",
        service: "ai-cafe-platform",
      });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler;

export default worker;
