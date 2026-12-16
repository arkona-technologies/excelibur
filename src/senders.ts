import * as VAPI from "vapi";
import { enforce, enforce_nonnull } from "vscript";
import { z } from "zod";
import { sender_interfaces, sender_interface_config } from "./core/network-config.js";
import { SenderConfig } from "./zod_types.js";
import assert from "assert";
import { StepProgressReporter } from "./progress.js";
import { allocate_rtp_resource } from "./core/rtp-allocation.js";

export async function apply_senders_config(
  vm: VAPI.AT1130.Root,
  config: z.infer<typeof SenderConfig>[],
  on_progress?: StepProgressReporter,
) {
  const find_existing_session = async (name: string) => {
    for (const existing of await vm.r_t_p_transmitter!.sessions.rows()) {
      if ((await existing.row_name.status.read()) === name) {
        return existing;
      }
    }
    return null;
  };

  for (const [index, conf] of config.entries()) {
    on_progress?.(index, config.length, `senders ${conf.label}`);
    console.log(
      `[${vm.raw.identify()}] Applying sender-config @${conf.stream_type}/${conf.id} with label ${conf.label}`,
    );
    const interfaces = await sender_interfaces(vm, sender_interface_config(conf, config));
    const get_transmitter = async () => {
      switch (conf.stream_type) {
        case "2110-20":
        case "2110-40":
        case "2042-20":
        case "2022-6":
        case "2110-22":
          return vm.r_t_p_transmitter?.video_transmitters.create_row({
            index: conf.id,
            allow_reuse_row: true,
          });
        case "2110-30":
          return vm.r_t_p_transmitter?.audio_transmitters.create_row({
            index: conf.id,
            allow_reuse_row: true,
          });
      }
    };
    const audio = conf.stream_type === "2110-30";
    const limits = vm.r_t_p_transmitter?.runtime_constants;
    const tx = await allocate_rtp_resource(
      get_transmitter, audio ? "audio transmitter" : "video transmitter",
      conf.id, `TX "${conf.label}" (${conf.stream_type})`,
      "Check that the TX id is supported and that transmitter capacity is available.",
      audio ? limits?.num_audiotransmitters : limits?.num_videotransmitters,
    );
    let session = await tx.generic.hosting_session.status.read();
    const needs_attachment = !session;
    if (!session) {
      session = (await find_existing_session(conf.label)) ??
        (await vm.r_t_p_transmitter!.sessions.create_row({ name: conf.label }));
    }
    enforce(!!session);
    await session.active.command.write(false);
    await session.interfaces.command.write(interfaces);
    if (needs_attachment) await tx.generic.hosting_session.command.write(session);
    await tx.row_name.command.write(conf.label);
    const get_ip_config = () => {
      switch (conf.stream_type) {
        case "2022-6":
        case "2110-20":
        case "2042-20":
        case "2110-22":
          return (tx as VAPI.AT1130.RTPTransmitter.VideoStreamerAsNamedTableRow)
            .generic.ip_configuration.video;
        case "2110-40":
          return (tx as VAPI.AT1130.RTPTransmitter.VideoStreamerAsNamedTableRow)
            .generic.ip_configuration.meta;
        case "2110-30":
          return (tx as VAPI.AT1130.RTPTransmitter.AudioStreamerAsNamedTableRow)
            .generic.ip_configuration.media;
      }
    };
    const ip_config = get_ip_config();
    if (conf.primary_destination_address) {
      await ip_config.primary.dst_address.command.write(
        `${conf.primary_destination_address}:${conf.primary_destination_port ?? 9000}`,
      );
      await ip_config.primary.header_settings.command.write({
        ...(await ip_config.primary.header_settings.status.read()),
        payload_type: conf.payload_type,
      });
    }
    if (conf.secondary_destination_address) {
      await ip_config.secondary.dst_address.command.write(
        `${conf.secondary_destination_address}:${conf.secondary_destination_port ?? 9000}`,
      );
      await ip_config.secondary.header_settings.command.write({
        ...(await ip_config.secondary.header_settings.status.read()),
        payload_type: conf.payload_type,
      });
    }

    function get_transport_format(): VAPI.AT1130.RTPTransmitter.VideoFormat {
      switch (conf.stream_type) {
        case "2022-6":
          return { variant: "ST2022_6", value: {} };
        case "2110-20":
          return {
            variant: "ST2110_20",
            value: {
              transmit_scheduler_uhd: false,
              add_st2110_40: false,
              packing_mode: "GPM",
            },
          };
        case "2042-20":
          return {
            variant: "ST2042",
            value: { add_st2110_40: false, compression: "C_4_44" },
          };
        case "2110-22":
          return {
            variant: "JPEG_XS",
            value: {
              add_st2110_40: false,
              omit_mandatory_pre_header: false,
              lvl_weight_mode: "visual_optimization",
              compression: { variant: "Ratio", value: { ratio: 10 } },
            },
          };
        case "2110-40":
        case "2110-30":
          assert(false);
      }
    }

    if (tx instanceof VAPI.AT1130.RTPTransmitter.AudioStreamerAsNamedTableRow) {
      await tx.configuration.transport_format.command.write({
        num_channels: conf.channel_count ? conf.channel_count : 16,
        format: conf.bit_depth ? conf.bit_depth : "L24",
        packet_time: conf.p_time ? conf.p_time : "p0_125",
      });
    }
    if (tx instanceof VAPI.AT1130.RTPTransmitter.VideoStreamerAsNamedTableRow) {
      if (conf.stream_type != "2110-30" && conf.stream_type != "2110-40")
        await tx.configuration.transport_format.command.write(
          get_transport_format(),
        );
      if (conf.stream_type === "2110-40") {
        const old = await tx.configuration.transport_format.status.read();
        enforce(
          old.variant != "ST2022_6",
          "ST2022_6 can not have associated -40 streams!",
        );
        await tx.configuration.transport_format.command.write({
          variant: old.variant,
          value: { ...old.value, add_st2110_40: true } as any,
        });
      }
    }
  }

  on_progress?.(config.length, config.length, "senders complete");

  for (const s of await vm.r_t_p_transmitter!.sessions.rows()) {
    vm.raw.write_unchecked({ kwl: s.raw.kwl, kw: "active_command" }, true);
  }
}
