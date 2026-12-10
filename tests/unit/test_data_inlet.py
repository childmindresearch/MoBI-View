"""Unit tests for the DataInlet class in the MoBI_View package."""

from typing import List, Tuple
from unittest.mock import MagicMock

import pytest
from pylsl import info as pylsl_info
from pylsl import inlet as pylsl_inlet
from pylsl import util as pylsl_util
from pytest_mock import MockFixture

from MoBI_View.core import config, data_inlet, exceptions


@pytest.fixture
def mock_lsl_info(
    mocker: MockFixture,
) -> Tuple[MagicMock, int, int, List[str], List[str], List[str]]:
    """Creates a mock StreamInfo object.

    The mock StreamInfo includes channel count, labels, types, units, and format.

    Returns:
        A tuple containing mock StreamInfo, channel count, channel format,
        labels, types, and units.
    """
    channel_count = 3
    channel_format = 1
    channel_labels = ["x", "y", "Pupil Size"]
    channel_types = ["Gaze position", "Gaze position", "Pupil diameter"]
    channel_units = ["px", "px", "mm"]

    info = mocker.MagicMock(spec=pylsl_info.StreamInfo)
    info.channel_count.return_value = channel_count
    info.channel_format.return_value = channel_format

    info.get_channel_labels.return_value = channel_labels
    info.get_channel_types.return_value = channel_types
    info.get_channel_units.return_value = channel_units

    info.name.return_value = "MockStreamName"
    info.type.return_value = "MockStreamType"
    info.source_id.return_value = "MockSourceID"
    info.nominal_srate.return_value = 120.0

    return (
        info,
        channel_count,
        channel_format,
        channel_labels,
        channel_types,
        channel_units,
    )


@pytest.fixture
def mock_stream_inlet(mocker: MockFixture) -> Tuple[MagicMock, List[float]]:
    """Creates a mock StreamInlet object.

    Returns:
        A tuple containing mock StreamInlet and sample data.
    """
    sample_data = [1.0, 2.0, 3.0]

    inlet = mocker.MagicMock(spec=pylsl_inlet.StreamInlet)
    inlet.pull_sample = mocker.MagicMock(return_value=(sample_data, 0.0))
    return inlet, sample_data


@pytest.fixture
def data_inlet_instance(
    mocker: MockFixture,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
    mock_stream_inlet: Tuple[MagicMock, List[float]],
) -> data_inlet.DataInlet:
    """Creates a DataInlet instance with a mock StreamInfo and StreamInlet."""
    info, *_ = mock_lsl_info
    inlet, _ = mock_stream_inlet

    mock_stream = mocker.patch(
        "MoBI_View.core.data_inlet.pylsl_inlet.StreamInlet", return_value=inlet
    )
    mock_stream.return_value.info.return_value = info
    return data_inlet.DataInlet(info)


def test_initialization(
    data_inlet_instance: data_inlet.DataInlet,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
) -> None:
    """Tests the initialization of the DataInlet class.

    Verifies that the DataInlet instance correctly initializes channel count, buffer
    shape, channel information, and pointer.

    Args:
        data_inlet_instance: Fixture providing the DataInlet instance.
        mock_lsl_info: Fixture providing mock StreamInfo.
    """
    (
        info,
        channel_count,
        channel_format,
        channel_labels,
        channel_types,
        channel_units,
    ) = mock_lsl_info

    expected_name = info.name.return_value
    expected_type = info.type.return_value
    expected_source_id = info.source_id.return_value

    assert data_inlet_instance.channel_count == channel_count
    assert data_inlet_instance.channel_format == channel_format
    assert data_inlet_instance.ptr == 0
    assert data_inlet_instance.buffers.shape == (
        config.Config.BUFFER_SIZE,
        channel_count,
    )
    assert data_inlet_instance.timestamps.shape == (config.Config.BUFFER_SIZE,)
    assert data_inlet_instance.channel_info["labels"] == channel_labels
    assert data_inlet_instance.channel_info["types"] == channel_types
    assert data_inlet_instance.channel_info["units"] == channel_units
    assert data_inlet_instance.stream_name == expected_name
    assert data_inlet_instance.stream_type == expected_type
    assert data_inlet_instance.source_id == expected_source_id
    assert data_inlet_instance.nominal_srate == 120.0


def test_initialization_disables_lsl_recovery(
    mocker: MockFixture,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
    mock_stream_inlet: Tuple[MagicMock, List[float]],
) -> None:
    """Tests the inlet is opened without LSL's automatic recovery.

    A recovering inlet holds LSL discovery ports until it is destroyed, so a
    lost stream must surface as StreamLostError instead.

    Args:
        mocker: Pytest-mock fixture.
        mock_lsl_info: Fixture providing mock StreamInfo.
        mock_stream_inlet: Fixture providing mock StreamInlet.
    """
    info, *_ = mock_lsl_info
    inlet, _ = mock_stream_inlet
    inlet.info.return_value = info
    mock_stream = mocker.patch(
        "MoBI_View.core.data_inlet.pylsl_inlet.StreamInlet", return_value=inlet
    )

    data_inlet.DataInlet(info)

    mock_stream.assert_called_once_with(info, recover=False)


@pytest.mark.parametrize(
    ("declared", "expected"),
    [
        (500.0, 500.0),
        (0.0, 0.0),
        (-1.0, 0.0),
        (float("nan"), 0.0),
        (float("inf"), 0.0),
    ],
)
def test_initialization_normalizes_nominal_srate(
    mocker: MockFixture,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
    mock_stream_inlet: Tuple[MagicMock, List[float]],
    declared: float,
    expected: float,
) -> None:
    """Tests irregular and invalid declared rates are reported as 0.0.

    Args:
        mocker: Pytest-mock fixture.
        mock_lsl_info: Fixture providing mock StreamInfo.
        mock_stream_inlet: Fixture providing mock StreamInlet.
        declared: The rate the stream declares.
        expected: The rate the inlet reports.
    """
    info, *_ = mock_lsl_info
    info.nominal_srate.return_value = declared
    inlet, _ = mock_stream_inlet
    inlet.info.return_value = info
    mocker.patch(
        "MoBI_View.core.data_inlet.pylsl_inlet.StreamInlet", return_value=inlet
    )

    assert data_inlet.DataInlet(info).nominal_srate == expected


def test_get_channel_information(
    data_inlet_instance: data_inlet.DataInlet,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
) -> None:
    """Tests the get_channel_information method of DataInlet.

    Ensures that channel information is correctly extracted from the StreamInfo.

    Args:
        data_inlet_instance: Fixture providing the DataInlet instance.
        mock_lsl_info: Fixture providing mock StreamInfo.
    """
    info, _, _, channel_labels, channel_types, channel_units = mock_lsl_info

    channel_info = data_inlet_instance.get_channel_information(info)

    assert channel_info == {
        "labels": channel_labels,
        "types": channel_types,
        "units": channel_units,
    }


def test_get_channel_information_missing(
    data_inlet_instance: data_inlet.DataInlet,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
) -> None:
    """Tests get_channel_information when metadata is missing.

    Ensures that default values are used when channel metadata is incomplete,
    missing or is of the wrong length.

    Args:
        data_inlet_instance: Fixture providing the DataInlet instance.
        mock_lsl_info: Fixture providing mock StreamInfo.
    """
    info, channel_count, *_ = mock_lsl_info
    info.get_channel_labels.return_value = [None] * channel_count
    info.get_channel_types.return_value = [None, None]
    info.get_channel_units.return_value = None
    expected_labels = [f"Channel {i + 1}" for i in range(channel_count)]
    expected_types = ["unknown"] * channel_count
    expected_units = ["unknown"] * channel_count

    channel_info = data_inlet_instance.get_channel_information(info)

    assert channel_info == {
        "labels": expected_labels,
        "types": expected_types,
        "units": expected_units,
    }


def test_get_channel_information_partially_missing(
    data_inlet_instance: data_inlet.DataInlet,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
) -> None:
    """Tests get_channel_information when metadata lists have incorrect lengths.

    Ensures that default values are used when metadata lists do not match channel_count.

    Args:
        data_inlet_instance: Fixture providing the DataInlet instance.
        mock_lsl_info: Fixture providing mock StreamInfo.
    """
    info, _, _, channel_labels, channel_types, channel_units = mock_lsl_info
    info.get_channel_labels.return_value = [None, channel_labels[1], None]
    info.get_channel_types.return_value = [channel_types[0], None, channel_types[2]]
    info.get_channel_units.return_value = channel_units[:2] + [None]
    expected_labels = ["Channel 1", "y", "Channel 3"]
    expected_types = ["Gaze position", "unknown", "Pupil diameter"]
    expected_units = ["px", "px", "unknown"]

    channel_info = data_inlet_instance.get_channel_information(info)

    assert channel_info == {
        "labels": expected_labels,
        "types": expected_types,
        "units": expected_units,
    }


def test_invalid_channel_count(
    mocker: MockFixture,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
) -> None:
    """Tests initialization when channel count is zero.

    Ensures that an InvalidChannelCountError is raised when there are no channels.

    Args:
        mocker: Fixture for mocking objects.
        mock_lsl_info: Fixture providing mock StreamInfo.
    """
    info, *_ = mock_lsl_info
    info.channel_count.return_value = 0

    mock_stream = mocker.patch(
        "MoBI_View.core.data_inlet.pylsl_inlet.StreamInlet",
        return_value=mocker.MagicMock(),
    )
    mock_stream.return_value.info.return_value = info
    with pytest.raises(
        exceptions.InvalidChannelCountError,
        match="Unable to plot data without channels.",
    ):
        data_inlet.DataInlet(info)


@pytest.mark.parametrize("invalid_channel_format", [0, 7])
def test_invalid_channel_format(
    mocker: MockFixture,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
    invalid_channel_format: int,
) -> None:
    """Parametrized test for channel_format validation in DataInlet initialization.

    Ensures that the `DataInlet` class raises an `InvalidChannelFormatError` for an
    unsupported channel format.

    Args:
        mocker: Fixture for mocking objects.
        mock_lsl_info: Fixture providing mock StreamInfo.
        invalid_channel_format: The channel format to test (Invalid).
    """
    info, *_ = mock_lsl_info
    info.channel_format.return_value = invalid_channel_format

    mock_stream = mocker.patch(
        "MoBI_View.core.data_inlet.pylsl_inlet.StreamInlet",
        return_value=mocker.MagicMock(),
    )
    mock_stream.return_value.info.return_value = info
    with pytest.raises(
        exceptions.InvalidChannelFormatError,
        match="Unable to process unsupported channel data.",
    ):
        data_inlet.DataInlet(info)


@pytest.mark.parametrize("valid_channel_format", [1, 2, 3, 4, 5, 6])
def test_valid_channel_format(
    mocker: MockFixture,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
    valid_channel_format: int,
) -> None:
    """Parametrized test for channel_format validation in DataInlet initialization.

    Ensures that the `DataInlet` class initializes for supported numeric and string
    channel formats.

    Args:
        mocker: Fixture for mocking objects.
        mock_lsl_info: Fixture providing mock StreamInfo.
        valid_channel_format: The channel format to test (Valid).
    """
    info, *_ = mock_lsl_info
    info.channel_format.return_value = valid_channel_format

    mock_stream = mocker.patch(
        "MoBI_View.core.data_inlet.pylsl_inlet.StreamInlet",
        return_value=mocker.MagicMock(),
    )
    mock_stream.return_value.info.return_value = info
    inlet = data_inlet.DataInlet(info)

    assert inlet.channel_format == valid_channel_format


def test_string_marker_sample(
    mocker: MockFixture,
    mock_lsl_info: Tuple[MagicMock, int, int, List[str], List[str], List[str]],
) -> None:
    """Tests string samples and timestamps are returned and buffered unchanged."""
    info, *_ = mock_lsl_info
    info.channel_count.return_value = 1
    info.channel_format.return_value = 3
    info.get_channel_labels.return_value = ["Marker"]
    info.get_channel_types.return_value = ["event"]
    info.get_channel_units.return_value = ["label"]

    inlet = mocker.MagicMock(spec=pylsl_inlet.StreamInlet)
    inlet.info.return_value = info
    inlet.pull_sample.side_effect = [(["experiment_start"], 10.0), (None, 0.0)]
    mocker.patch(
        "MoBI_View.core.data_inlet.pylsl_inlet.StreamInlet", return_value=inlet
    )

    marker_inlet = data_inlet.DataInlet(info)
    samples, timestamps = marker_inlet.pull_chunk()

    assert samples == [["experiment_start"]]
    assert timestamps == [10.0]
    assert marker_inlet.buffers.dtype == object
    assert marker_inlet.buffers[0].tolist() == samples[0]
    assert marker_inlet.timestamps[0] == timestamps[0]
    assert marker_inlet.ptr == 1
    assert inlet.pull_sample.call_count == 2


def test_pull_chunk_drains_available_samples(
    data_inlet_instance: data_inlet.DataInlet,
    mock_stream_inlet: Tuple[MagicMock, List[float]],
) -> None:
    """Tests pull_chunk drains samples and preserves their LSL timestamps."""
    inlet, _ = mock_stream_inlet
    inlet.pull_sample.side_effect = [
        ([1.0, 2.0, 3.0], 10.0),
        ([4.0, 5.0, 6.0], 10.1),
        (None, 0.0),
    ]

    samples, timestamps = data_inlet_instance.pull_chunk()

    assert samples == [[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]]
    assert timestamps == [10.0, 10.1]
    assert data_inlet_instance.buffers[:2].tolist() == samples
    assert data_inlet_instance.timestamps[:2].tolist() == timestamps
    assert data_inlet_instance.ptr == 2
    assert inlet.pull_sample.call_count == 3


def test_pull_chunk_keeps_samples_and_timestamps_aligned_after_wraparound(
    data_inlet_instance: data_inlet.DataInlet,
    mock_stream_inlet: Tuple[MagicMock, List[float]],
) -> None:
    """Tests timestamp storage uses the same ring-buffer index as its sample."""
    inlet, _ = mock_stream_inlet
    data_inlet_instance.ptr = config.Config.BUFFER_SIZE - 1
    inlet.pull_sample.side_effect = [
        ([1.0, 2.0, 3.0], 10.0),
        ([4.0, 5.0, 6.0], 10.1),
        (None, 0.0),
    ]

    samples, timestamps = data_inlet_instance.pull_chunk()

    assert samples == [[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]]
    assert timestamps == [10.0, 10.1]
    assert data_inlet_instance.buffers[-1].tolist() == samples[0]
    assert data_inlet_instance.timestamps[-1] == timestamps[0]
    assert data_inlet_instance.buffers[0].tolist() == samples[1]
    assert data_inlet_instance.timestamps[0] == timestamps[1]


def test_pull_chunk_stops_at_max_samples(
    data_inlet_instance: data_inlet.DataInlet,
    mock_stream_inlet: Tuple[MagicMock, List[float]],
) -> None:
    """Tests max_samples bounds the work performed by one chunk pull."""
    inlet, _ = mock_stream_inlet
    inlet.pull_sample.side_effect = [
        ([1.0, 2.0, 3.0], 10.0),
        ([4.0, 5.0, 6.0], 10.1),
    ]

    samples, timestamps = data_inlet_instance.pull_chunk(max_samples=1)

    assert samples == [[1.0, 2.0, 3.0]]
    assert timestamps == [10.0]
    inlet.pull_sample.assert_called_once_with(timeout=0.0)


@pytest.mark.parametrize(
    "invalid_timestamp",
    [10.0, 9.0, float("nan"), float("inf"), float("-inf")],
    ids=["duplicate", "decreasing", "nan", "positive-infinity", "negative-infinity"],
)
def test_pull_chunk_rejects_invalid_timestamps_without_buffering(
    data_inlet_instance: data_inlet.DataInlet,
    mock_stream_inlet: Tuple[MagicMock, List[float]],
    invalid_timestamp: float,
) -> None:
    """Tests invalid chunks raise before any samples or timestamps are buffered."""
    inlet, sample = mock_stream_inlet
    inlet.pull_sample.side_effect = [(sample, 10.0), (sample, invalid_timestamp)]
    buffers_before = data_inlet_instance.buffers.copy()
    timestamps_before = data_inlet_instance.timestamps.copy()

    with pytest.raises(ValueError, match="finite and strictly increasing"):
        data_inlet_instance.pull_chunk()

    assert data_inlet_instance.ptr == 0
    assert (data_inlet_instance.buffers == buffers_before).all()
    assert (data_inlet_instance.timestamps == timestamps_before).all()


@pytest.mark.parametrize("next_timestamp", [10.0, 9.0])
def test_pull_chunk_rejects_timestamp_regression_across_polls(
    data_inlet_instance: data_inlet.DataInlet,
    mock_stream_inlet: Tuple[MagicMock, List[float]],
    next_timestamp: float,
) -> None:
    """Tests duplicates and backwards time are rejected even after an empty poll."""
    inlet, sample = mock_stream_inlet
    inlet.pull_sample.return_value = (sample, 10.0)
    data_inlet_instance.pull_chunk(max_samples=1)
    inlet.pull_sample.return_value = (None, 0.0)
    data_inlet_instance.pull_chunk()
    inlet.pull_sample.return_value = (sample, next_timestamp)
    buffers_before = data_inlet_instance.buffers.copy()
    timestamps_before = data_inlet_instance.timestamps.copy()

    with pytest.raises(ValueError, match="finite and strictly increasing"):
        data_inlet_instance.pull_chunk(max_samples=1)

    assert data_inlet_instance.ptr == 1
    assert (data_inlet_instance.buffers == buffers_before).all()
    assert (data_inlet_instance.timestamps == timestamps_before).all()


def test_pull_chunk_accepts_zero_as_first_timestamp(
    data_inlet_instance: data_inlet.DataInlet,
    mock_stream_inlet: Tuple[MagicMock, List[float]],
) -> None:
    """Tests zero is accepted when there is no previously buffered timestamp."""
    inlet, sample = mock_stream_inlet
    inlet.pull_sample.return_value = (sample, 0.0)
    expected_result = ([sample], [0.0])

    result = data_inlet_instance.pull_chunk(max_samples=1)

    assert result == expected_result
    assert data_inlet_instance.buffers[0].tolist() == sample
    assert data_inlet_instance.timestamps[0] == 0.0
    assert data_inlet_instance.ptr == 1


@pytest.mark.parametrize(
    "next_timestamp", [13.0, 12.5], ids=["duplicate", "decreasing"]
)
def test_pull_chunk_rejects_invalid_timestamps_after_wraparound(
    data_inlet_instance: data_inlet.DataInlet,
    mock_stream_inlet: Tuple[MagicMock, List[float]],
    next_timestamp: float,
) -> None:
    """Tests validation compares against the newest slot, not the final array slot."""
    inlet, sample = mock_stream_inlet
    data_inlet_instance.ptr = config.Config.BUFFER_SIZE + 1
    data_inlet_instance.buffers[-1] = sample
    data_inlet_instance.buffers[0] = sample
    data_inlet_instance.timestamps[-1] = 12.0
    data_inlet_instance.timestamps[0] = 13.0
    inlet.pull_sample.return_value = (sample, next_timestamp)
    buffers_before = data_inlet_instance.buffers.copy()
    timestamps_before = data_inlet_instance.timestamps.copy()
    ptr_before = data_inlet_instance.ptr

    with pytest.raises(ValueError, match="finite and strictly increasing"):
        data_inlet_instance.pull_chunk(max_samples=1)

    assert data_inlet_instance.ptr == ptr_before
    assert (data_inlet_instance.buffers == buffers_before).all()
    assert (data_inlet_instance.timestamps == timestamps_before).all()


def test_pull_chunk_stream_lost(
    data_inlet_instance: data_inlet.DataInlet,
    mock_stream_inlet: Tuple[MagicMock, List[float]],
) -> None:
    """Tests draining the LSL stream when the stream is lost.

    Ensures that a StreamLostError is raised if the LSL stream is lost during
    sample pulling.

    Args:
        data_inlet_instance: Fixture providing the DataInlet instance.
        mock_stream_inlet: Fixture providing mock StreamInlet.
    """
    inlet, _ = mock_stream_inlet
    inlet.pull_sample.side_effect = pylsl_util.LostError

    with pytest.raises(
        exceptions.StreamLostError, match="Stream source has been lost."
    ):
        data_inlet_instance.pull_chunk()
