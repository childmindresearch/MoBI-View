"""Module providing the DataInlet class for MoBI_View.

The DataInlet class is responsible for acquiring and buffering data from LSL streams.
"""

import math
from typing import Dict, List, Tuple

import numpy as np
from pylsl import info as pylsl_info
from pylsl import inlet as pylsl_inlet
from pylsl import util as pylsl_util

from MoBI_View.core import config, exceptions

SampleValue = int | float | str


class DataInlet:
    """Stores metadata and buffered samples for a single LSL stream.

    The DataInlet validates stream configuration, normalizes channel metadata,
    and keeps a buffer of recent samples for downstream consumers.

    Attributes:
        inlet: The LSL stream inlet for acquiring data.
        stream_name: The name of the LSL stream.
        stream_type: The content type of the LSL stream (e.g., EEG, Gaze).
        source_id: The source ID of the LSL stream (unique identifier).
        channel_info: Information about channels, including labels, types, and units.
        channel_count: The number of channels in the LSL stream.
        channel_format: The format (data type) of the channel data.
        nominal_srate: The declared sampling rate in Hz, or 0.0 for irregular
            streams (LSL's IRREGULAR_RATE) and invalid declarations.
        buffers: Sample buffer initialized to empty strings for channel format 3
            (LSL string channels), or zeros for supported numeric formats.
        timestamps: Buffer of LSL timestamps aligned with `buffers`.
        ptr: Pointer to the current index in the buffer.
    """

    def __init__(self, partial_info: pylsl_info.StreamInfo) -> None:
        """Initializes the DataInlet instance and performs initial validation.

        Sets up the LSL stream inlet, extracts channel information, and validates
        the channel count and format before initializing the sample buffers.

        LSL's automatic recovery is disabled. A recovering inlet searches for its
        lost source until it is destroyed, holding ports in LSL's small discovery
        port range. A few sources that stop for good, or come back under new
        source IDs, can fill that range, and unicast discovery then misses new
        outlets bound outside it. A lost source raises StreamLostError from
        pull_chunk instead, and discovery adds the stream again if it reappears.

        Args:
            partial_info: The partial StreamInfo from resolve_streams().
            Per pylsl, inlet.info() must be called to get the full metadata.

        Raises:
            InvalidChannelCountError: If the stream has no channels.
            InvalidChannelFormatError: If the sample data type is invalid.
        """
        self.inlet = pylsl_inlet.StreamInlet(partial_info, recover=False)
        info: pylsl_info.StreamInfo = self.inlet.info()

        self.stream_name: str = info.name()
        self.stream_type: str = info.type()
        self.source_id: str = info.source_id()
        self.channel_info: Dict[str, List[str]] = self.get_channel_information(info)
        self.channel_count: int = info.channel_count()
        self.channel_format: int = info.channel_format()
        nominal_srate = float(info.nominal_srate())
        self.nominal_srate: float = (
            nominal_srate if math.isfinite(nominal_srate) and nominal_srate > 0 else 0.0
        )

        if self.channel_count <= 0:
            raise exceptions.InvalidChannelCountError(
                "Unable to plot data without channels."
            )

        valid_channel_formats = {1, 2, 3, 4, 5, 6}
        if self.channel_format not in valid_channel_formats:
            raise exceptions.InvalidChannelFormatError(
                "Unable to process unsupported channel data."
            )

        buffer_shape = (config.Config.BUFFER_SIZE, self.channel_count)
        if self.channel_format == 3:
            self.buffers: np.ndarray = np.full(buffer_shape, "", dtype=object)
        else:
            self.buffers = np.zeros(buffer_shape)
        self.timestamps: np.ndarray = np.zeros(config.Config.BUFFER_SIZE)
        self.ptr: int = 0

    def get_channel_information(
        self, info: pylsl_info.StreamInfo
    ) -> Dict[str, List[str]]:
        """Extracts channel information from the StreamInfo.

        Gathers channel-specific information from the LSL StreamInfo object, such as
        channel labels, types, and units. If any of this information is missing or
        contains `None` values, default values are used.

        Args:
            info: Information about the LSL stream.

        Returns:
            A dictionary containing channel information with keys 'labels',
            'types', and 'units'. If metadata is missing, default values are used.
        """
        channel_labels = info.get_channel_labels() or []
        channel_types = info.get_channel_types() or []
        channel_units = info.get_channel_units() or []

        channel_count = info.channel_count()
        channel_info: Dict[str, List[str]] = {"labels": [], "types": [], "units": []}

        channel_info["labels"] = [
            channel_labels[i]
            if i < len(channel_labels) and channel_labels[i] is not None
            else f"Channel {i + 1}"
            for i in range(channel_count)
        ]
        channel_info["types"] = [
            channel_types[i]
            if i < len(channel_types) and channel_types[i] is not None
            else "unknown"
            for i in range(channel_count)
        ]
        channel_info["units"] = [
            channel_units[i]
            if i < len(channel_units) and channel_units[i] is not None
            else "unknown"
            for i in range(channel_count)
        ]

        return channel_info

    def pull_chunk(
        self, max_samples: int = config.Config.MAX_SAMPLES_PER_POLL
    ) -> Tuple[List[List[SampleValue]], List[float]]:
        """Drains available samples from the LSL inlet without blocking.

        Timestamps must be finite and strictly increasing within the chunk and
        relative to the last buffered sample, so duplicates are rejected too.
        This is an application requirement, not a guarantee made by every LSL
        source. A rejected chunk does not update the ring buffers or pointer;
        samples already pulled from LSL cannot be put back into its queue.

        Args:
            max_samples: Maximum number of samples to pull in this call.

        Returns:
            A tuple of samples and their aligned timestamps in seconds on the
            source's LSL clock. This is a monotonic clock, not Unix time; clocks
            on different computers may have different offsets. No clock-offset
            correction is applied here.

        Raises:
            StreamLostError: If the stream source has been lost. The inlet does
                not recover, so it should be discarded.
            ValueError: If a timestamp is non-finite, duplicated, or decreasing.
        """
        samples: List[List[SampleValue]] = []
        timestamps: List[float] = []
        previous_timestamp = (
            float(self.timestamps[(self.ptr - 1) % config.Config.BUFFER_SIZE])
            if self.ptr > 0
            else None
        )
        try:
            for _ in range(max_samples):
                sample, timestamp = self.inlet.pull_sample(timeout=0.0)
                if not sample:
                    break

                timestamp = float(timestamp)
                if not math.isfinite(timestamp):
                    raise ValueError(
                        f"Stream {self.stream_name!r} timestamps must be finite and "
                        f"strictly increasing: non-finite timestamp {timestamp!r}."
                    )
                if previous_timestamp is not None and timestamp == previous_timestamp:
                    raise ValueError(
                        f"Stream {self.stream_name!r} timestamps must be finite and "
                        f"strictly increasing: duplicate timestamp {timestamp!r}."
                    )
                if previous_timestamp is not None and timestamp < previous_timestamp:
                    raise ValueError(
                        f"Stream {self.stream_name!r} timestamps must be finite and "
                        f"strictly increasing: {timestamp!r} is less than "
                        f"{previous_timestamp!r}."
                    )
                samples.append(list(sample))
                timestamps.append(timestamp)
                previous_timestamp = timestamp
        except pylsl_util.LostError:
            raise exceptions.StreamLostError("Stream source has been lost.")

        for sample, timestamp in zip(samples, timestamps):
            index = self.ptr % config.Config.BUFFER_SIZE
            self.buffers[index] = sample
            self.timestamps[index] = timestamp
            self.ptr += 1

        return samples, timestamps
