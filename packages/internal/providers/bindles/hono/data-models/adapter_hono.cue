package adapter_hono

HonoAdapterBoundary: {
	package_name:     "@hobo/bindles-hono"
	framework:        "hono"
	entrypoint_shape: "() => (Request) => Response | Promise<Response>"
}
