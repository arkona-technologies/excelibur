import type * as VAPI from "vapi";

export async function allocate_rtp_resource<T>(
  create: () => T | Promise<T>,
  resource: string,
  index: number,
  context: string,
  guidance: string,
  capacity?: number,
): Promise<NonNullable<T>> {
  try {
    const row = await create();
    if (row == null) throw new Error(`The card has no ${resource} row`);
    return row;
  } catch (cause) {
    const capacity_note = capacity && capacity > 0
      ? ` The card reports a maximum of ${capacity} ${resource}s.`
      : "";
    throw new Error(
      `${context}: The card could not allocate ${resource} ID ${index}.${capacity_note} ${guidance}`,
      { cause },
    );
  }
}

export async function allocate_video_receiver(
  vm: VAPI.AT1130.Root,
  index: number,
  context: string,
  guidance: string,
) {
  const receiver = vm.r_t_p_receiver;
  return allocate_rtp_resource(
    () => receiver?.video_receivers.create_row({ allow_reuse_row: true, index }),
    "video receiver", index, context, guidance,
    receiver?.runtime_constants?.max_video_receivers,
  );
}
