import * as VAPI from "vapi";
import { z } from "zod";
import { ReceiverConfig } from "./zod_types.js";
import { Duration, enforce, enforce_nonnull, Timestamp } from "vscript";
import { receiver_interfaces } from "./core/network-config.js";
import { allocate_rtp_resource, allocate_video_receiver } from "./core/rtp-allocation.js";
import { lock_to_genlock } from "vutil/rtp_receiver.js";
import { StepProgressReporter } from "./progress.js";

export async function apply_receivers_config(
  vm: VAPI.AT1130.Root,
  config: z.infer<typeof ReceiverConfig>[],
  on_progress?: StepProgressReporter,
) {
  const find_existing_session = async (name: string) => {
    for (const existing of await vm.r_t_p_receiver!.sessions.rows()) {
      if ((await existing.row_name.status.read()) === name) {
        return existing;
      }
    }
    return null;
  };

  if (
    config.filter((c) => c.uhd).filter((c) => c.stream_type != "2110-30")
      .length > 8
  ) {
    await vm.r_t_p_receiver?.settings.buffer_sizes.command.write({
      ...(await vm.r_t_p_receiver.settings.buffer_sizes.status.read()),
      for_2110_20_uhd_singlelink: "UpTo48MB",
    });
  }
  for (const [index, conf] of config.entries()) {
    on_progress?.(index, config.length, `receivers ${conf.label}`);
    console.log(
      `[${vm.raw.identify()}] Applying receiver-config @${conf.stream_type}/${conf.id} with label ${conf.label}`,
    );
    const interfaces = await receiver_interfaces(vm, conf);
    const get_receiver = () => {
      switch (conf.stream_type) {
        case "2110-20":
        case "2110-40":
        case "2042-20":
        case "2022-6":
        case "2110-22":
          return allocate_video_receiver(
            vm,
            conf.id,
            `RX "${conf.label}" (${conf.stream_type})`,
            "Check that the RX id is supported by the card and that video receiver capacity is available.",
          );
        case "2110-30":
          return allocate_rtp_resource(
            () => vm.r_t_p_receiver?.audio_receivers.create_row({ index: conf.id, allow_reuse_row: true }),
            "audio receiver", conf.id, `RX "${conf.label}" (${conf.stream_type})`,
            "Check that the RX id is supported and that audio receiver capacity is available.",
            vm.r_t_p_receiver?.runtime_constants?.max_audio_receivers,
          );
      }
    };
    const rx = enforce_nonnull(await get_receiver());
    await rx.row_name.command.write(conf.label).catch((_) => {
      console.log(`Renaming RX ${rx.index} failed`);
    });
    await rx.generic.initiate_readout_on.command.write("FirstStreamPresent");
    let session = await rx.generic.hosting_session.status.read();
    const needs_attachment = !session;
    if (!session) {
      session = (await find_existing_session(conf.label)) ??
        (await vm.r_t_p_receiver!.sessions.create_row({ name: conf.label }));
    }
    enforce(!!session);
    await session.active.command.write(false);
    await session.interfaces.command.write(interfaces);
    if (needs_attachment) await rx.generic.hosting_session.command.write(session);
    if (conf.switch_type == "Patch") {
      await session.switch_type.command.write({
        variant: conf.switch_type,
        value: {},
      });
    } else {
      await session.switch_type.command.write({
        variant: conf.switch_type,
        value: { switch_time: new Timestamp(1) },
      });
    }

    await rx.generic.timing.safety_margin.command.write(
      new Duration(4, "ms"),
    );
    await rx.media_specific.capabilities.command.write(null);
    if (rx instanceof VAPI.AT1130.RTPReceiver.VideoReceiverAsNamedTableRow) {
      if (conf.uhd) {
        await rx.media_specific.capabilities.command
          .write({
            supports_2022_6: true,
            read_speed: lock_to_genlock(rx),
            st2110_20_caliber: "ST2110_singlelink_uhd",
            supports_2110_40: true,
            supports_clean_switching: true,
            supports_uhd_sample_interleaved: false,
            jpeg_xs_caliber:
              conf.stream_type === "2110-22" ? "JPEG_XS_singlelink_uhd" : null,
            st2042_2_caliber:
              conf.stream_type === "2042-20" ? "ST2042_2_singlelink_uhd" : null,
          });
      } else {
        await rx.media_specific.capabilities.command
          .write({
            supports_2022_6: true,
            read_speed: lock_to_genlock(rx),
            st2110_20_caliber: "ST2110_upto_3G",
            supports_2110_40: true,
            supports_clean_switching: true,
            supports_uhd_sample_interleaved: false,
            jpeg_xs_caliber:
              conf.stream_type == "2110-22" ? "JPEG_XS_upto_3G" : null,
            st2042_2_caliber:
              conf.stream_type == "2042-20" ? "ST2042_2_upto_3G" : null,
          });
      }

      await session.active.command.write(false);
      if (conf.sync) {
        await rx.generic.timing.target.command.write({
          variant: "TimeSource",
          value: { t_src: vm.p_t_p_clock.output, alignment: "FrameStart" },
        });
      } else {
        await rx.generic.timing.target.command.write({
          variant: "IngressPlusX",
          value: { read_delay: new Duration(4, "ms") },
        });
      }
    }
    if (rx instanceof VAPI.AT1130.RTPReceiver.AudioReceiverAsNamedTableRow) {
      await rx.media_specific.capabilities.command
        .write({
          payload_limit: "AtMost1984Bytes",
          read_speed: lock_to_genlock(rx),
          channel_capacity: conf.channel_capacity,
          supports_clean_switching: true,
        });
      const maybe_foregin_receiver = vm.r_t_p_receiver?.video_receivers.row(
        conf.id,
      );
      if (
        conf.sync &&
        !!maybe_foregin_receiver &&
        (
          await vm.r_t_p_receiver?.video_receivers.raw.allocated_indices()
        )?.includes(conf.id)
      ) {
        await rx.generic.timing.target.command.write({
          variant: "ForeignReadDelay",
          value: {
            foreign_receiver: maybe_foregin_receiver.generic,
            extra_delay: new Duration(0, "ms"),
          },
        });
      } else {
        await rx.generic.timing.target.command.write({
          variant: "IngressPlusX",
          value: { read_delay: new Duration(4, "ms") },
        });
      }
    }
  }
  on_progress?.(config.length, config.length, "receivers complete");
  for (const s of await vm.r_t_p_receiver!.sessions.rows()) {
    vm.raw.write_unchecked({ kwl: s.raw.kwl, kw: "active_command" }, true);
  }
}
